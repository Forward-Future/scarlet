import { applyOps, clipDuration, clipEnd, cutSliverLimit, planTransitions, sourceAt, sourceToTimeline, type ColorClip, type MediaAsset, type MediaClip, type Timeline, type TimelineOp } from "@scarlet/timeline";
import { z } from "zod/v3";
import { round3 } from "./analysis.js";
import { coverCanvas, fillsCanvas, hiddenCanvasBox, maskRectAt, mirrored, pictureBox, type Box } from "./framing.js";

/** Pictures on screen for less than this between two others are reported. How long one should hold is the skill's call. */
export const BRIEF_PICTURE_SECONDS = 1;
/** Underlying footage (such as A-roll) exposed for less than this between graphics with a fading edge is reported. */
export const BRIEF_FADE_GAP_SECONDS = 1.5;

/** A picture the edit shows for a moment between two others. Times are seconds on the edited timeline. */
export interface BriefPicture {
  from: number;
  to: number;
  seconds: number;
  /** The clips on screen through it, top first, and the ones before and after it. */
  shows: string[];
  before: string[];
  after: string[];
  /**
   * Ends of it that are cuts in a recording itself rather than clip edges: `at` on the timeline, `source` in the
   * recording's seconds, and `changed`, the share of what the clip shows there that changed at once, in percent.
   */
  recordingCuts?: Array<{ at: number; clip: string; source: number; changed: number }>;
  /**
   * True when a fade on either side of a switch between overlays exposes the picture beneath. The clips can touch
   * even when the outgoing graphic disappears before its replacement is visible.
   */
  throughFade?: true;
  /** The graphic whose edge made it: one with the picture beneath showing around it, up a few frames past a cut there or up a few frames late. */
  card?: string;
}

/** A cut in a recording's picture, as the engine reads it (`/picture-cuts`): source seconds and the cells it changed. */
export interface RecordingCut { at: number; exactAt?: number; share: number; cells: string }
/** The grid a recording cut's cells are on, columns by rows, row by row, one bit each. */
export const CUT_GRID = { cols: 64, rows: 36 } as const;
/** A cut in a recording that changes at least this share of what a clip shows of it changes the picture on screen. */
export const CUT_SHOWN = 0.25;

/** The area of its source a clip puts on screen at `local` seconds, as fractions of the source, or null when none is. */
export function sourceOnScreen(clip: MediaClip, local: number, source: { width: number; height: number }, canvas: { width: number; height: number }): Box | null {
  const [l, t, r, b] = pictureBox(clip, local, source, canvas);
  const seen: Box = [Math.max(0, l), Math.max(0, t), Math.min(1, r), Math.min(1, b)];
  if (seen[2] <= seen[0] || seen[3] <= seen[1] || r <= l || b <= t) return null;
  const look = clip.transform;
  const [cl, ct, cr, cb] = mirrored([look?.cropLeft ?? 0, look?.cropTop ?? 0, 1 - (look?.cropRight ?? 0), 1 - (look?.cropBottom ?? 0)], look ?? {});
  const cw = cr - cl, ch = cb - ct;
  return mirrored([cl + (seen[0] - l) / (r - l) * cw, ct + (seen[1] - t) / (b - t) * ch, cl + (seen[2] - l) / (r - l) * cw, ct + (seen[3] - t) / (b - t) * ch], look ?? {});
}

/** The share of an area of the source that a recording cut changed: of the grid's cells centred in it, or the one under its middle. */
export function cutShareOf(cut: Pick<RecordingCut, "cells">, area: Box): number {
  const bits = Buffer.from(cut.cells, "base64"), { cols, rows } = CUT_GRID;
  const on = (x: number, y: number) => (bits[(y * cols + x) >> 3]! >> ((y * cols + x) & 7)) & 1;
  let inside = 0, changed = 0;
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
    const cx = (x + 0.5) / cols, cy = (y + 0.5) / rows;
    if (cx < area[0] || cx > area[2] || cy < area[1] || cy > area[3]) continue;
    inside++;
    changed += on(x, y);
  }
  if (inside) return changed / inside;
  const x = Math.min(cols - 1, Math.floor((area[0] + area[2]) / 2 * cols)), y = Math.min(rows - 1, Math.floor((area[1] + area[3]) / 2 * rows));
  return on(x, y);
}

type PictureClip = MediaClip | ColorClip;
type Layer = { clip: MediaClip; order: number; source: { width: number; height: number } };
type Shown = { clip: MediaClip; order: number; box: Box };
type SceneLayer = { clip: PictureClip; order: number; source: { width: number; height: number } };
type SceneShown = { clip: PictureClip; order: number; source: { width: number; height: number }; box: Box; fills: boolean };
const near = (a: number, b: number, by: number) => Math.abs(a - b) <= by;

function clipBox(clip: PictureClip, local: number, source: { width: number; height: number }, canvas: { width: number; height: number }): Box {
  return pictureBox(clip.kind === "media" ? clip : { transform: clip.transform }, local, source, canvas);
}

function clipIdentity(clip: PictureClip): string {
  return clip.kind === "media" ? clip.mediaId : `color:${clip.color}`;
}

function exactCutTime(cut: Pick<RecordingCut, "at" | "exactAt">, asset?: MediaAsset): number {
  const base = cut.exactAt ?? cut.at;
  return asset?.fps && Math.abs(Math.round(base * asset.fps) / asset.fps - base) <= 0.0006
    ? Math.round(base * asset.fps) / asset.fps
    : base;
}

function visibleCutBetween(
  clip: MediaClip,
  fromSrc: number,
  toSrc: number,
  source: { width: number; height: number },
  canvas: { width: number; height: number },
  asset: MediaAsset | undefined,
  cuts: ReadonlyMap<string, readonly RecordingCut[]> | undefined,
): RecordingCut | undefined {
  const list = cuts?.get(clip.mediaId);
  if (!list?.length) return undefined;
  const lo = Math.min(fromSrc, toSrc), hi = Math.max(fromSrc, toSrc);
  if (hi - lo <= 1e-4) return undefined;
  for (const cut of list) {
    const cutAt = exactCutTime(cut, asset);
    const eps = cut.exactAt !== undefined ? 1e-4 : 1e-3;
    if (cutAt <= lo + eps || cutAt >= hi - eps) continue;
    const local = Math.max(0, Math.min(clipDuration(clip), sourceToTimeline(clip, cutAt) - clip.timelineIn));
    const area = sourceOnScreen(clip, local, source, canvas);
    if (area && cutShareOf(cut, area) >= CUT_SHOWN) return cut;
  }
  return undefined;
}

/** Whether an asset can opaquely cover the frame behind it (non-alpha video/image/graphic, or a full-frame rendered graphic). */
export function isOpaqueAsset(asset: MediaAsset | undefined): asset is MediaAsset {
  if (!asset) return false;
  if (asset.kind === "graphic") return asset.graphic?.fullFrame === true || asset.hasAlpha === false;
  return (asset.kind === "video" || asset.kind === "image") && !asset.hasAlpha;
}

/** Whether `clip` fades in through alpha at its start, revealing whatever lies beneath as it enters. */
function clipFadesIn(clip: PictureClip, asset: MediaAsset | undefined): boolean {
  if (clip.kind !== "media") return false;
  return clip.videoFadeIn > 0 || playsGraphicEdge(clip, asset, "in");
}

/** Whether `clip` fades out through alpha at its end, revealing whatever lies beneath as it leaves. */
function clipFadesOut(clip: PictureClip, asset: MediaAsset | undefined): boolean {
  return clip.kind === "media" && (clip.videoFadeOut > 0 || playsGraphicEdge(clip, asset, "out"));
}

/**
 * Whether a card comes or goes by itself at that edge of its clip. One trimmed inside the last fifth of its own entrance or
 * exit still does, being all but off the picture by then: a website card trimmed two frames short of its 0.7 s fade was read
 * as hanging over the next shot (2026-12-15), and one trimmed four frames short as staying up while the camera returned
 * (2026-12-16). A card that moves all along has no still stretch near its edge, so no more than the engine reads a fade over counts.
 */
function playsGraphicEdge(clip: MediaClip, asset: MediaAsset | undefined, edge: "in" | "out") {
  if (clip.freezeFrame || !asset?.graphic) return false;
  const { fadesIn, fadesOut, holds } = asset.graphic, { duration } = asset;
  const within = (left: number, whole: number) => left <= Math.max(0.05, Math.min(0.85, whole) * 0.2) + 1e-6;
  if (clip.reverse ? edge === "out" : edge === "in") return fadesIn === true && within(clip.sourceIn, holds?.[0]?.start ?? 0);
  return fadesOut === true && (duration === undefined || within(duration - clip.sourceOut, duration - (holds?.at(-1)?.end ?? duration)));
}

/**
 * Where the picture on screen changes and changes again within a moment. A pass ended a screen insert 0.13 s before the
 * dialogue cut where it punched in on the camera, so the wide camera played for four frames between the screen and the
 * tight framing (2026-11-16). The picture is what the viewer sees: each opaque picture (including full-frame rendered
 * graphics) from the top track down to where the video is full. A cut between two pieces of a recording at the
 * same framing is not a change of picture, and neither is a framing that moves on across a clip edge. A direct
 * transition or single-track fade is left alone, while an upper-track graphic or overlay fading out to reveal the
 * picture beneath briefly (or dipping through it at a touching join) before another takes its place is reported with
 * `throughFade: true`.
 *
 * A recording can cut inside a clip too. A pass laid 2.5 s of a screen recording over the camera in which the recording
 * switched to another window and back, so the viewer saw three pictures in two seconds (2026-11-18). With `cuts`, a
 * recording's cuts (by media id) that change enough of what a clip on screen shows of it are changes of picture as well.
 */
export function briefPictures(timeline: Timeline, media: readonly MediaAsset[], canvas: Canvas,
  min = BRIEF_PICTURE_SECONDS, cuts?: ReadonlyMap<string, readonly RecordingCut[]>, unseen = false): BriefPicture[] {
  return briefPicturesIn(pictureChanges(timeline, media, canvas, cuts), min, unseen);
}

type Canvas = { width: number; height: number; fps?: number };

type Cut = NonNullable<BriefPicture["recordingCuts"]>[number];

/** The pictures of a version as layers, and what shows of them at a moment: each opaque one from the top track down to the first that fills the video. */
function pictureLayers(timeline: Timeline, assets: ReadonlyMap<string, MediaAsset>, canvas: { width: number; height: number }) {
  // A transparent graphic can reveal the camera as it clears without ever hiding the entire shot.
  // Keep those edges separate from the opaque layers that determine cuts and occlusion.
  const graphics: Array<{ clip: MediaClip; asset: MediaAsset; order: number; end: number }> = [];
  const layers: SceneLayer[] = timeline.tracks.flatMap((track, order) => track.kind !== "video" || track.hidden ? [] :
    track.clips.flatMap((clip): SceneLayer[] => {
      if (clip.enabled === false) return [];
      if (clip.kind === "color") {
        if (clip.opacity <= 0) return [];
        return [{ clip, order, source: { width: canvas.width, height: canvas.height } }];
      }
      if (clip.kind !== "media" || clip.opacity <= 0) return [];
      const asset = assets.get(clip.mediaId);
      if (asset?.kind === "graphic") graphics.push({ clip, asset, order, end: clipEnd(clip) });
      if (!isOpaqueAsset(asset)) return [];
      return [{ clip, order, source: { width: asset.width || canvas.width, height: asset.height || canvas.height } }];
    }));
  layers.sort((a, b) => b.order - a.order);
  const ends = layers.map(l => clipEnd(l.clip));
  const start = layers.length ? Math.min(...layers.map(l => l.clip.timelineIn)) : 0;
  const end = Math.max(0, ...ends);
  // Each stretch of the timeline lists the layers that reach into it, top first, so a moment's picture reads only
  // those: reading every layer for every clip edge took seconds on a long edit.
  const span = Math.max(end, 1e-3) / Math.max(1, layers.length), slots = Math.max(1, layers.length);
  const slotOf = (t: number) => Math.min(slots - 1, Math.max(0, Math.floor(t / span) || 0));
  const bySlot: number[][] = Array.from({ length: slots }, () => []);
  layers.forEach((l, i) => { for (let s = slotOf(l.clip.timelineIn), last = slotOf(ends[i]!); s <= last; s++) bySlot[s]!.push(i); });

  function picture(t: number, maxOrder = Infinity): SceneShown[] {
    const shown: SceneShown[] = [], hidden: Box[] = [];
    for (const i of bySlot[slotOf(t)]!) {
      const { clip, order, source } = layers[i]!;
      if (order >= maxOrder || !(clip.timelineIn <= t && t < ends[i]!)) continue;
      const box = clipBox(clip, t - clip.timelineIn, source, canvas);
      if (box[2] <= 0 || box[3] <= 0 || box[0] >= 1 || box[1] >= 1) continue;
      const hides = hiddenCanvasBox(clip, t - clip.timelineIn, source, canvas, box);
      shown.push({ clip, order, source, box, fills: !!hides && coverCanvas([hides]) });
      if (hides) hidden.push(hides);
      if (hides && coverCanvas(hidden)) break;
    }
    return shown;
  }
  return { layers, graphics, start, end, picture };
}

/** The recordings and stills on picture at a moment of a version, top first. */
export function picturesOn(timeline: Timeline, media: readonly MediaAsset[], canvas: { width: number; height: number }): (t: number) => MediaClip[] {
  const { picture } = pictureLayers(timeline, new Map(media.map(m => [m.id, m])), canvas);
  return t => picture(t).flatMap(({ clip }) => clip.kind === "media" ? [clip] : []);
}

/** A stretch of a version with the same pictures up: each recording, still and card by name, with its share of the video in percent, the largest first. */
export interface PictureStretch { from: number; to: number; pictures: Array<{ name: string; share: number }> }

/** Seconds between two looks, the least a stretch lasts to be listed (a flash is another check's), and the least of the video a see-through card covers to be one. */
const LOOK_STEP = 0.5, LEAST_STRETCH = 1, LEAST_SOLID = 0.02;

/** What is on picture from the start of a version to its end. A see-through card counts for the box its solid part sits in. */
export function picturesShown(timeline: Timeline, media: readonly MediaAsset[], canvas: { width: number; height: number }): PictureStretch[] {
  const assets = new Map(media.map(m => [m.id, m]));
  const { end, picture } = pictureLayers(timeline, assets, canvas);
  const seeThrough: Array<{ clip: MediaClip; asset: MediaAsset; order: number }> = [];
  timeline.tracks.forEach((track, order) => {
    if (track.kind === "video" && !track.hidden) for (const clip of track.clips) {
      const asset = clip.kind === "media" && clip.enabled !== false && clip.opacity > 0 ? assets.get(clip.mediaId) : undefined;
      if (clip.kind === "media" && asset && (asset.graphic?.opaqueShare ?? 1) > LEAST_SOLID && !isOpaqueAsset(asset)) seeThrough.push({ clip, asset, order });
    }
  });
  const rows: Array<PictureStretch & { key: string }> = [];
  for (let from = 0; from < end; from += LOOK_STEP) {
    const t = from + LOOK_STEP / 2, up = new Map<string, number>();
    const add = (name: string, [left, top, right, bottom]: Box) => {
      const share = 100 * Math.max(0, Math.min(1, right) - Math.max(0, left)) * Math.max(0, Math.min(1, bottom) - Math.max(0, top));
      up.set(name, Math.max(up.get(name) ?? 0, share < 10 ? Math.round(share) : 5 * Math.round(share / 5)));
    };
    const seen = picture(t), behind = seen.find(s => s.fills)?.order ?? -1;
    for (const { clip, box } of seen) add(clip.kind === "media" ? assets.get(clip.mediaId)!.name : "plain color", box);
    for (const { clip, asset, order } of seeThrough) if (order > behind && clip.timelineIn <= t && t < clipEnd(clip)) {
      add(asset.name, solidBox(clip, asset, clipBox(clip, t - clip.timelineIn, { width: asset.width || canvas.width, height: asset.height || canvas.height }, canvas)));
    }
    const pictures = [...up].flatMap(([name, share]) => share ? [{ name, share }] : []).sort((a, b) => b.share - a.share), key = JSON.stringify(pictures), last = rows.at(-1);
    if (last?.key === key) last.to = from + LOOK_STEP;
    else rows.push({ from, to: from + LOOK_STEP, pictures, key });
  }
  return rows.flatMap(({ key: _, ...row }) => row.to - row.from >= LEAST_STRETCH ? [row] : []);
}

/** Where the solid part of a see-through graphic lands, for one placed over `box`: all of it when that was never measured. */
function solidBox(clip: MediaClip, asset: MediaAsset, box: Box): Box {
  const solid = asset.graphic?.box, crop = clip.transform;
  if (!solid) return box;
  const left = crop?.cropLeft ?? 0, top = crop?.cropTop ?? 0, across = 1 - left - (crop?.cropRight ?? 0), down = 1 - top - (crop?.cropBottom ?? 0);
  const x = (n: number) => box[0] + Math.max(0, Math.min(1, (n - left) / across)) * (box[2] - box[0]);
  const y = (n: number) => box[1] + Math.max(0, Math.min(1, (n - top) / down)) * (box[3] - box[1]);
  return [x(solid[0]), y(solid[1]), x(solid[2]), y(solid[3])];
}

function pictureChanges(timeline: Timeline, media: readonly MediaAsset[], canvas: Canvas,
  cuts?: ReadonlyMap<string, readonly RecordingCut[]>) {
  const assets = new Map(media.map(m => [m.id, m]));
  const { layers, graphics, start, end, picture } = pictureLayers(timeline, assets, canvas);
  const crop = (c: PictureClip) => [c.transform?.cropLeft ?? 0, c.transform?.cropTop ?? 0, c.transform?.cropRight ?? 0, c.transform?.cropBottom ?? 0];
  const same = (a: SceneShown[], b: SceneShown[], tBefore?: number, tAfter?: number) => a.length === b.length && a.every((x, i) => {
    const y = b[i]!;
    if (clipIdentity(x.clip) !== clipIdentity(y.clip)) return false;
    if (!x.box.every((v, k) => near(v, y.box[k]!, 0.003)) || !crop(x.clip).every((v, k) => near(v, crop(y.clip)[k]!, 0.001))) return false;
    // Two clips from the same multi-scene recording at the same framing are still different scenes if a visible
    // recording cut lies between their source timestamps.
    if (tBefore !== undefined && tAfter !== undefined && x.clip.kind === "media" && y.clip.kind === "media" && x.clip !== y.clip && cuts?.get(x.clip.mediaId)?.length) {
      if (visibleCutBetween(x.clip, sourceAt(x.clip, tBefore), sourceAt(y.clip, tAfter), x.source, canvas, assets.get(x.clip.mediaId), cuts)) return false;
    }
    return true;
  });

  // Clip edges within a millisecond of each other are one change, read just before the first and just after the last.
  const times = layers.flatMap(l => [l.clip.timelineIn, clipEnd(l.clip)]).filter(t => t > 0 && t < end).sort((a, b) => a - b);
  const edges: [number, number][] = [];
  for (const t of times) {
    const last = edges.at(-1);
    if (last && t - last[1] < 1e-3) last[1] = t;
    else edges.push([t, t]);
  }
  const changes: { at: number; exactAt: number; before: SceneShown[]; after: SceneShown[]; cut?: Cut }[] = [];
  for (const [first, last] of edges) {
    const tBefore = first - 1e-6, tAfter = last + 1e-6;
    const before = picture(tBefore), after = picture(tAfter);
    if (!same(before, after, tBefore, tAfter)) changes.push({ at: round3(first), exactAt: first, before, after });
  }
  // Instantaneous `ease: "hold"` keyframe steps inside a clip change the picture too — including a step a fraction of a
  // millisecond after a clip starts, which flashes frame 0 with the previous framing before snapping on frame 1.
  const holdTimes: Array<{ at: number; clip: MediaClip; trackOrder: number }> = [];
  for (const { clip, order } of layers) {
    if (clip.kind !== "media") continue;
    const kfs = (clip.keyframes ?? []).filter(k => !k.mask || Object.keys(k.transform ?? {}).length > 0).sort((a, b) => a.time - b.time);
    const dur = clipEnd(clip) - clip.timelineIn;
    for (let i = 1; i < kfs.length; i++) {
      if ((kfs[i - 1]!.ease ?? "linear") !== "hold") continue;
      const local = kfs[i]!.time;
      if (local <= 1e-6 || local >= dur - 1e-6) continue;
      const at = clip.timelineIn + local;
      if (at <= 0 || at >= end) continue;
      if (edges.some(([first, last]) => at >= first - 1e-5 && at <= last + 1e-5)) continue;
      holdTimes.push({ at, clip, trackOrder: order });
    }
  }
  holdTimes.sort((a, b) => a.at - b.at);
  const holdGroups: Array<{ first: number; last: number; clips: Array<{ clip: MediaClip; trackOrder: number }> }> = [];
  for (const h of holdTimes) {
    const last = holdGroups.at(-1);
    if (last && h.at - last.last < 1e-5) { last.last = h.at; last.clips.push({ clip: h.clip, trackOrder: h.trackOrder }); }
    else holdGroups.push({ first: h.at, last: h.at, clips: [{ clip: h.clip, trackOrder: h.trackOrder }] });
  }
  const sourceJumpsAt = (clip: MediaClip, trackOrder: number, side: "start" | "end") => {
    const edge = side === "start" ? clip.timelineIn : clipEnd(clip);
    const adj = layers.find(l => l.order === trackOrder && l.clip.kind === "media" && l.clip !== clip && l.clip.mediaId === clip.mediaId &&
      near(side === "start" ? clipEnd(l.clip) : l.clip.timelineIn, edge, 0.002))?.clip;
    if (!adj || adj.kind !== "media") return true;
    return Math.abs(side === "start" ? clip.sourceIn - adj.sourceOut : adj.sourceIn - clip.sourceOut) > 0.05;
  };
  for (const { first, last, clips: stepped } of holdGroups) {
    const before = picture(first - 1e-6), after = picture(last + 1e-6);
    if (same(before, after)) continue;
    changes.push({ at: round3(first), exactAt: first, before, after });
    // Even if a clip entered with the same framing as the clip before it (so `edges` saw no framing change), a hold
    // step within FLASH_SECONDS of a real source-jump cut still flashes 1–3 frames of the old framing on the new shot.
    for (const { clip, trackOrder } of stepped) {
      if (!before.some(s => s.clip === clip)) continue;
      if (first - clip.timelineIn <= FLASH_SECONDS + 1e-6 && sourceJumpsAt(clip, trackOrder, "start") &&
        !changes.some(c => Math.abs(c.exactAt - clip.timelineIn) < 1e-5)) {
        changes.push({ at: round3(clip.timelineIn), exactAt: clip.timelineIn, before: picture(clip.timelineIn - 1e-6), after: before });
      }
      const cEnd = clipEnd(clip);
      if (cEnd - last <= FLASH_SECONDS + 1e-6 && sourceJumpsAt(clip, trackOrder, "end") &&
        !changes.some(c => Math.abs(c.exactAt - cEnd) < 1e-5)) {
        changes.push({ at: round3(cEnd), exactAt: cEnd, before: after, after: picture(cEnd + 1e-6) });
      }
    }
  }
  // A cut in a recording, inside a clip that shows it, changes the picture there unless it falls on a clip edge.
  if (cuts?.size) for (const { clip, source } of layers) {
    if (clip.kind !== "media") continue;
    const asset = assets.get(clip.mediaId);
    for (const cut of cuts.get(clip.mediaId) ?? []) {
      const cutAt = exactCutTime(cut, asset);
      const edgeEps = cut.exactAt !== undefined ? 1e-4 : 1e-3;
      if (cutAt <= clip.sourceIn + edgeEps || cutAt >= clip.sourceOut - edgeEps) continue;
      const at = sourceToTimeline(clip, cutAt);
      if (edges.some(([first, last]) => at >= first - edgeEps && at <= last + edgeEps)) continue;
      const shown = picture(at);
      if (!shown.some(s => s.clip === clip)) continue;
      const area = sourceOnScreen(clip, at - clip.timelineIn, source, canvas);
      const share = area ? cutShareOf(cut, area) : 0;
      if (share < CUT_SHOWN) continue;
      changes.push({ at: round3(at), exactAt: at, before: shown, after: shown, cut: { at: round3(at), clip: clip.id, source: round3(cutAt), changed: Math.round(share * 100) } });
    }
  }
  changes.sort((a, b) => a.exactAt - b.exactAt);
  // A dissolve or fade blends one picture into the next over its length: it is not a hard change to judge here.
  const blended = (c: (typeof changes)[number]) => [...c.before, ...c.after].some(({ clip }) =>
    clip.kind === "media" && (
      (clip.transitionIn && near(clip.timelineIn, c.exactAt, 0.002)) ||
      (clip.videoFadeIn > 0 && near(clip.timelineIn, c.exactAt, 0.002)) ||
      (clip.videoFadeOut > 0 && near(clipEnd(clip), c.exactAt, 0.002))));
  const filling = (shown: readonly SceneShown[]) => shown.find(s => s.fills);
  // A requested dissolve with no spare footage can play as a straight cut.
  let transitions: Map<string, string | undefined> | undefined;
  const playsTransition = (out: PictureClip, into: PictureClip) => {
    if (into.kind !== "media" || !into.transitionIn) return false;
    transitions ??= new Map(planTransitions(timeline, assets, canvas.fps ?? 30).joins
      .filter(j => j.end > j.start).map(j => [j.clipId, j.outgoingClipId]));
    return transitions.get(into.id) === out.id;
  };
  /** The clip edges within `by` seconds of `t`. */
  const edgesNear = (t: number, by: number) => edges.map(([first]) => first).filter(at => Math.abs(at - t) < by);
  /** Whether the picture under track `order` cuts at `t`: to another picture or framing, or to another moment of the recording. */
  const cutsBeneath = (t: number, order: number) => {
    const tBefore = t - 1e-6, tAfter = t + 1e-3, before = picture(tBefore, order), after = picture(tAfter, order);
    if (!before.length || !after.length) return false;
    if (before.some(({ clip }) => clip.kind === "media" && clip.videoFadeOut > 0 && near(clipEnd(clip), t, 0.002)) ||
      after.some(({ clip }) => clip.kind === "media" && (clip.transitionIn || clip.videoFadeIn > 0) && near(clip.timelineIn, t, 0.002))) return false;
    return !same(before, after, tBefore, tAfter) ||
      after.some(({ clip, order: on }) => clip.kind === "media" && near(clip.timelineIn, t, 0.001) && sourceJumpsAt(clip, on, "start"));
  };
  return { assets, changes, picture, same, filling, blended, start, end, graphics, canvas, playsTransition, edgesNear, cutsBeneath };
}

type PictureChanges = ReturnType<typeof pictureChanges>;

/** Catch a card clearing just as another graphic takes over, including exits animated inside the page.
 * The camera can move or cut underneath without interrupting the sequence of graphics. */
function graphicFadeDips({ graphics, picture, filling, canvas, playsTransition }: PictureChanges, limit: number): BriefPicture[] {
  if (graphics.length < 2) return [];
  const found: BriefPicture[] = [];
  const visibleAt = ({ clip, asset, order }: typeof graphics[number], t: number) => {
    const cover = filling(picture(t));
    if (cover && cover.order > order) return false;
    return !!sourceOnScreen(clip, t - clip.timelineIn, { width: asset.width || canvas.width, height: asset.height || canvas.height }, canvas);
  };
  // Exclude small overlays such as name straps. Older renders only recorded built-in animation,
  // so a pair with no coverage measurement needs evidence of a rendered entrance or exit.
  const cards = graphics.filter(({ asset }) => (asset.graphic?.opaqueShare ?? 1) >= 0.125)
    .sort((a, b) => a.clip.timelineIn - b.clip.timelineIn);
  // Use the last edge still showing. A short insert layered inside a longer one can start later and end earlier.
  let last: typeof cards[number] | undefined;
  for (const b of cards) {
    const a = last;
    if (!a || b.end >= a.end) last = b;
    if (!a) continue;
    const from = a.end, to = b.clip.timelineIn, gap = to - from;
    if (gap < -1e-6 || gap >= limit - 1e-6 || a.clip.mediaId === b.clip.mediaId) continue;
    const out = clipFadesOut(a.clip, a.asset), into = clipFadesIn(b.clip, b.asset);
    if (!out && !into) continue;
    if (!(out && into) && !a.clip.videoFadeOut && !b.clip.videoFadeIn && playsTransition(a.clip, b.clip)) continue;
    if (a.asset.graphic?.opaqueShare === undefined && b.asset.graphic?.opaqueShare === undefined &&
        !playsGraphicEdge(a.clip, a.asset, "out") && !playsGraphicEdge(b.clip, b.asset, "in") &&
        !isOpaqueAsset(a.asset) && !isOpaqueAsset(b.asset)) continue;
    if (!visibleAt(a, from - 1e-6) || !visibleAt(b, to + 1e-6)) continue;
    const order = Math.min(a.order, b.order);
    const middle = (from + to) / 2;
    if (gap > 1e-6 && picture(middle).some(s => s.order >= order)) continue;
    const beneath = picture(middle, order);
    if (!beneath.length) continue;
    found.push({
      from: round3(from), to: round3(to), seconds: round3(Math.max(0, gap)), throughFade: true,
      before: [a.clip.id], after: [b.clip.id], shows: beneath.map(s => s.clip.id),
    });
  }
  return found;
}

/**
 * Catch a card that comes or goes a few frames off a cut beneath it: it hangs over the next shot, or the next shot plays
 * bare before it. The picture shows around a card, so its edges aren't among the changes of picture above. A run ended a
 * card at 72.04, 1.4 ms past the cut it was made for, and the next take's first frame played under it (2026-12-15).
 * One that fades in or out by itself has nothing to see at that edge.
 */
function cardsOffCuts({ graphics, picture, filling, edgesNear, cutsBeneath, canvas }: PictureChanges, min: number): BriefPicture[] {
  const fps = canvas.fps ?? 30, limit = Math.min(min, cutSliverLimit(fps));
  // The first frame at or after a time. Two times on the same frame look the same.
  const frame = (t: number) => Math.ceil(t * fps - 0.01);
  const found: BriefPicture[] = [];
  for (const { clip, asset, order, end } of graphics) {
    if ((asset.graphic?.opaqueShare ?? 1) < 0.125 || end - clip.timelineIn <= 2 * limit || isOpaqueAsset(asset)) continue;
    const shown = (t: number) => [...(clip.timelineIn <= t && t < end ? [clip.id] : []), ...picture(t, order).map(s => s.clip.id)];
    for (const [edge, fades] of [[clip.timelineIn, clipFadesIn(clip, asset)], [end, clipFadesOut(clip, asset)]] as const) {
      if (fades) continue;
      const cuts = edgesNear(edge, limit).filter(at => cutsBeneath(at, order)).sort((a, b) => Math.abs(a - edge) - Math.abs(b - edge));
      const cut = cuts[0];
      if (cut === undefined || cuts.some(at => frame(at) === frame(edge))) continue;
      const from = Math.min(cut, edge), to = Math.max(cut, edge), cover = filling(picture((from + to) / 2));
      if (cover && cover.order > order) continue;
      found.push({ from: round3(from), to: round3(to), seconds: round3(to - from) || 0.001,
        shows: shown((from + to) / 2), before: shown(from - 1e-6), after: shown(to + 1e-6), card: clip.id });
    }
  }
  return found;
}

/**
 * The video shows what is on at each frame's own time, so a stretch no frame falls in is never seen: a clip that ends part
 * of a frame before the next one starts leaves one, as the end of a sped-up shot does, and so does a recording that
 * changes a hair inside a clip. `unseen` gives those as well: their edges still belong on one cut.
 */
function briefPicturesIn(scene: PictureChanges, min: number, unseen = false): BriefPicture[] {
  const { assets, changes, picture, filling, blended, start, end, canvas: { fps } } = scene;
  // As the renderer places a frame: a time read to the millisecond is up to half of one off it (FRAME_SLACK in packages/render).
  const frameAt = (t: number) => Math.ceil((t - 1e-3) * fps! - 1e-6);
  const seen = (from: number, to: number) => unseen || !fps || frameAt(from) < frameAt(to);
  const found: BriefPicture[] = [];
  const coveredByOverlayGap = new Set<number>();
  const maxFadeLimit = min >= BRIEF_PICTURE_SECONDS ? Math.max(min, BRIEF_FADE_GAP_SECONDS) : min;

  // Opening picture at t = 0 lasting under `min` before the first hard change (when start > 0, `start` is already in `changes`).
  if (changes.length > 0 && start <= 1e-3) {
    const first = changes[0]!;
    const dt = first.exactAt - start;
    const fadesAtStart = first.before.some(({ clip }) => clip.kind === "media" && (clip.videoFadeIn > 0 || !!clip.transitionIn) && near(clip.timelineIn, start, 0.002));
    if (first.before.length > 0 && dt > 1e-3 && dt < min - 1e-6 && (!!first.cut || (!blended(first) && !fadesAtStart))) {
      found.push({
        from: round3(start), to: first.at, seconds: round3(dt) || 0.001,
        shows: first.before.map(s => s.clip.id), before: [], after: first.after.map(s => s.clip.id),
        ...(first.cut && { recordingCuts: [first.cut] }),
      });
    }
  }

  for (let i = 0; i < changes.length; i++) {
    const a = changes[i]!;

    // Touching join where a full-frame overlay fades out and the next fades in over footage beneath (0 s dip to A-roll).
    const outFill = filling(a.before), inTouch = filling(a.after);
    if (outFill && inTouch && outFill.clip.id !== inTouch.clip.id &&
      near(clipEnd(outFill.clip), a.exactAt, 0.002) && near(inTouch.clip.timelineIn, a.exactAt, 0.002)) {
      const beneath = picture(a.exactAt, Math.min(outFill.order, inTouch.order));
      if (beneath.length) {
        const outFades = clipFadesOut(outFill.clip, outFill.clip.kind === "media" ? assets.get(outFill.clip.mediaId) : undefined);
        const inFades = clipFadesIn(inTouch.clip, inTouch.clip.kind === "media" ? assets.get(inTouch.clip.mediaId) : undefined);
        const directTransition = inTouch.clip.kind === "media" && scene.playsTransition(outFill.clip, inTouch.clip) &&
          (outFill.clip.kind !== "media" || outFill.clip.videoFadeOut === 0) && inTouch.clip.videoFadeIn === 0 && !(outFades && inFades);
        if ((outFades || inFades) && !directTransition) {
          found.push({
            from: a.at, to: a.at, seconds: 0,
            shows: beneath.map(s => s.clip.id),
            before: a.before.map(s => s.clip.id),
            after: a.after.map(s => s.clip.id),
            throughFade: true,
          });
        }
      }
    }

    if (i + 1 >= changes.length) continue;

    // Full-frame upper layer ends, briefly exposing the picture beneath, then another full-frame upper layer covers it.
    if (outFill && inTouch && outFill.order > inTouch.order && near(clipEnd(outFill.clip), a.exactAt, 0.002)) {
      let matched = false;
      let curUnderOrder = inTouch.order;
      for (let j = i + 1; j < changes.length; j++) {
        const b = changes[j]!;
        const dt = b.exactAt - a.exactAt;
        if (dt >= maxFadeLimit - 1e-6) break;
        const nextFill = filling(b.after);
        if (nextFill && nextFill.order > curUnderOrder && near(nextFill.clip.timelineIn, b.exactAt, 0.002)) {
          const outFades = clipFadesOut(outFill.clip, outFill.clip.kind === "media" ? assets.get(outFill.clip.mediaId) : undefined);
          const inFades = clipFadesIn(nextFill.clip, nextFill.clip.kind === "media" ? assets.get(nextFill.clip.mediaId) : undefined);
          const throughFade = outFades || inFades;
          const limit = outFades && inFades ? maxFadeLimit : min;
          if (dt < limit - 1e-6) {
            const shows = [...new Set(changes.slice(i, j).flatMap(c => c.after.map(s => s.clip.id)))];
            const inRecording = [a.cut, b.cut].filter((c): c is Cut => !!c);
            if (throughFade || seen(a.exactAt, b.exactAt)) {
              found.push({
                from: a.at, to: b.at, seconds: round3(dt) || 0.001,
                shows, before: a.before.map(s => s.clip.id), after: b.after.map(s => s.clip.id),
                ...(inRecording.length && { recordingCuts: inRecording }),
                ...(throughFade && { throughFade: true }),
              });
            }
            for (let k = i; k < j; k++) coveredByOverlayGap.add(k);
            matched = true;
          }
          break;
        }
        if (!nextFill || nextFill.order >= outFill.order) break;
        curUnderOrder = nextFill.order;
      }
      if (matched) continue;
    }

    if (coveredByOverlayGap.has(i)) continue;
    const b = changes[i + 1]!;
    const dt = b.exactAt - a.exactAt;
    // Never let a fade or transition on a clip edge hide a hard scene cut inside the recording itself.
    if (dt >= min - 1e-6 || (!a.cut && !b.cut && (blended(a) || blended(b))) || !seen(a.exactAt, b.exactAt)) continue;
    const inRecording = [a.cut, b.cut].filter((c): c is Cut => !!c);
    found.push({ from: a.at, to: b.at, seconds: round3(dt) || 0.001, shows: a.after.map(s => s.clip.id),
      before: a.before.map(s => s.clip.id), after: b.after.map(s => s.clip.id), ...(inRecording.length && { recordingCuts: inRecording }) });
  }

  // Closing picture lasting under `min` after the last hard change before the edit ends.
  if (changes.length > 0 && !coveredByOverlayGap.has(changes.length - 1)) {
    const last = changes.at(-1)!;
    const dt = end - last.exactAt;
    const fadesAtEnd = last.after.some(({ clip }) => clip.kind === "media" && clip.videoFadeOut > 0 && near(clipEnd(clip), end, 0.002));
    if (last.after.length > 0 && dt > 1e-3 && dt < min - 1e-6 && (last.cut ? seen(last.exactAt, end) : !blended(last) && !fadesAtEnd)) {
      found.push({
        from: last.at, to: round3(end), seconds: round3(dt) || 0.001,
        shows: last.after.map(s => s.clip.id), before: last.before.map(s => s.clip.id), after: [],
        ...(last.cut && { recordingCuts: [last.cut] }),
      });
    }
  }
  // Keep the richer list of shots from the full-frame check when both saw the same join.
  for (const dip of graphicFadeDips(scene, maxFadeLimit)) {
    if (!found.some(f => f.before.includes(dip.before[0]!) && f.after.includes(dip.after[0]!))) found.push(dip);
  }
  for (const off of cardsOffCuts(scene, min)) {
    if (!found.some(f => near(f.from, off.from, 0.002) && near(f.to, off.to, 0.002))) found.push(off);
  }
  return found.sort((a, b) => a.from - b.from);
}

/** A visible zoom or reposition followed by a different full-frame picture, possibly with the old one as an inset.
 * This is save feedback only. The framing can land exactly on the cut, with no intermediate clip to find or trim. */
function movesBeforeSwitch({ changes, picture, filling, blended, assets }: PictureChanges) {
  const moves = [];
  let visibleSince = 0;
  for (const change of changes) {
    const outgoing = filling(change.before)?.clip, incoming = filling(change.after)?.clip;
    const shownFrom = visibleSince;
    if (outgoing !== incoming) visibleSince = change.exactAt;
    if (outgoing?.kind !== "media" || !outgoing.keyframes?.length || !incoming || clipIdentity(outgoing) === clipIdentity(incoming)) continue;
    if (outgoing.mask || incoming.mask || blended(change)) continue;
    if (near(incoming.timelineIn, change.exactAt, 0.002) && clipFadesIn(incoming, incoming.kind === "media" ? assets.get(incoming.mediaId) : undefined)) continue;
    if (near(clipEnd(outgoing), change.exactAt, 0.002) && clipFadesOut(outgoing, assets.get(outgoing.mediaId))) continue;

    const keys = outgoing.keyframes.filter(k => !k.mask || Object.keys(k.transform ?? {}).length > 0).sort((a, b) => a.time - b.time);
    for (let i = keys.length - 1; i > 0; i--) {
      const a = keys[i - 1]!, b = keys[i]!;
      const moveTo = outgoing.timelineIn + b.time;
      const gap = change.exactAt - moveTo;
      if (gap >= BRIEF_PICTURE_SECONDS) break;
      if (gap < -0.001 || a.ease === "hold") continue;
      const moveFrom = Math.max(shownFrom, outgoing.timelineIn, outgoing.timelineIn + a.time);
      if (moveTo <= moveFrom) break;
      // Compare what was actually visible. A move under a cutaway or straight into the inset isn't a second move.
      const start = picture(moveFrom + 1e-6).find(s => s.clip === outgoing);
      const end = filling(picture(Math.min(change.exactAt, moveTo) - 1e-6));
      if (!start || end?.clip !== outgoing || !start.box.some((v, j) => Math.abs(v - end.box[j]!) >= 0.03)) continue;
      const inset = change.after.find(s => s.clip.kind === "media" && s.clip.mediaId === outgoing.mediaId);
      moves.push({
        clip: outgoing.id, moveFrom: round3(moveFrom), moveTo: round3(moveTo),
        switchAt: change.at, gap: Math.max(0, round3(gap)), nextClip: incoming.id,
        ...(inset && { inset: inset.clip.id }),
      });
      break;
    }
  }
  return moves;
}

export const MOVE_BEFORE_SWITCH_NEXT =
  "In moveBeforeSwitch, `clip` changes framing from `moveFrom` to `moveTo`, then `nextClip` fills the frame at `switchAt`. " +
  "`gap` is the hold in seconds (0 means the move lands on the switch). `inset` is the same recording still visible over the new shot. Check the two moves together against the brief and skills.";

/**
 * The brief pictures an edit makes: those it leaves as they were (the same recordings for the same time) aren't news.
 * `fresh` names recordings whose cuts weren't known when the run last saved: a brief picture at one of their cuts is
 * news, as it wasn't reported then.
 */
function comparePictures(before: Timeline | null, after: Timeline, media: readonly MediaAsset[], canvas: Canvas,
  cuts?: ReadonlyMap<string, readonly RecordingCut[]>, fresh: ReadonlySet<string> = new Set(), unseen = false) {
  // Each timeline's clips by id, read once for all its brief pictures.
  const clipsOf = new Map<Timeline, Map<string, Timeline["tracks"][number]["clips"][number]>>();
  const mediaIds = (tl: Timeline, ids: readonly string[]) => {
    let clips = clipsOf.get(tl);
    if (!clips) clipsOf.set(tl, clips = new Map(tl.tracks.flatMap(t => t.clips.map(c => [c.id, c] as const))));
    return ids.map(id => { const c = clips!.get(id); return c?.kind === "media" ? c.mediaId : c?.kind === "color" ? `color:${c.color}` : id; }).join(",");
  };
  const sig = (tl: Timeline, f: BriefPicture) => f.throughFade
    ? `${f.seconds}|${mediaIds(tl, f.shows)}|fade|${mediaIds(tl, f.before)}>${mediaIds(tl, f.after)}`
    : `${f.seconds}|${mediaIds(tl, f.shows)}`;
  const mediaOf = new Map(after.tracks.flatMap(t => t.clips.map(c => [c.id, c.kind === "media" ? c.mediaId : ""] as const)));
  const previous = before && pictureChanges(before, media, canvas, cuts);
  const current = pictureChanges(after, media, canvas, cuts);
  const had = new Set(before && previous ? briefPicturesIn(previous, BRIEF_PICTURE_SECONDS, unseen).map(f => sig(before, f)) : []);
  const brief = briefPicturesIn(current, BRIEF_PICTURE_SECONDS, unseen)
    .filter(f => !had.has(sig(after, f)) || f.recordingCuts?.some(c => fresh.has(mediaOf.get(c.clip) ?? "")));
  return { brief, previous, current };
}

/** Only brief pictures can participate in the existing clip-edge placement logic, those no frame shows among them. */
export function newBriefPictures(...[before, after, media, canvas, cuts, fresh]: Parameters<typeof newPictureWarnings>) {
  return comparePictures(before, after, media, canvas, cuts, fresh, true).brief;
}

/** Check camera moves on the saved edit only, reusing the visible pictures at each cut. */
export function newPictureWarnings(...args: Parameters<typeof comparePictures>) {
  const { brief, previous, current } = comparePictures(...args);
  const moveKey = (m: ReturnType<typeof movesBeforeSwitch>[number]) =>
    [m.clip, m.nextClip, m.inset, round3(m.moveTo - m.moveFrom), m.gap].join("|");
  const earlier = new Set(previous ? movesBeforeSwitch(previous).map(moveKey) : []);
  const moves = movesBeforeSwitch(current).filter(m => !earlier.has(moveKey(m)));
  return { brief, moves };
}

export const BRIEF_PICTURES_NEXT = `Each stretch in briefPictures without a fade shows that picture for under ${BRIEF_PICTURE_SECONDS} s between two others (or at the start or end of the edit), from \`from\` to \`to\` in seconds of the edit. ` +
  "If it shouldn't play that briefly, run the shot before or after over it, or move the change onto the same cut. " +
  "An end listed in recordingCuts is a cut in the recording itself, at `source` seconds of it, such as a switch to another window or page, " +
  "and `changed` is how much of what the clip shows changed there, in percent: to keep it off screen, end or start the clip on that cut, " +
  "or take the picture from a stretch of the recording that holds.";

export const BRIEF_FADE_NEXT = "In briefPictures, `throughFade` means a fade at the end of `before` or the start of `after` reveals the picture beneath. " +
  "`from` and `to` are the clip edges in timeline seconds. Even at zero gap, check for a fade built into either graphic and a camera move between them. " +
  "For a direct switch, hold the outgoing picture until the incoming one is visible. Remove clip fades and trim or redraw any built-in fades at the join.";

export const briefPicturesNext = (brief: readonly BriefPicture[]) =>
  !brief.some(b => b.throughFade) ? BRIEF_PICTURES_NEXT
    : brief.every(b => b.throughFade) ? BRIEF_FADE_NEXT : `${BRIEF_PICTURES_NEXT} ${BRIEF_FADE_NEXT}`;

/** A picture this short between two others is a flash: its edge goes onto the cut beside it unless the save says `briefPictures: "keep"`. */
export const FLASH_SECONDS = 0.1;

/**
 * Whether a save moves the edges of the pictures it would show for a moment (`flashesOntoCuts`, `edgesOntoRecordingCuts`)
 * or keeps them where the model placed them. The editor said of a picture shown under a second "it should never do that"
 * (2026-11-18), so moving them is the default, as the stock skills ask in words; an editor whose skill wants such a
 * picture gets it with `keep`, and a run that finds a move wrong puts the edge back with it.
 */
export const BriefPicturesInput = z.enum(["move", "keep"]).optional().describe(
  `A picture this save would show for a moment between two others: \`move\` (the default) puts its edge on the cut beside it, one of ${FLASH_SECONDS} s or less laid over the edit onto the edit's cut (metCut) and an insert that runs under ${BRIEF_PICTURE_SECONDS} s past a cut in its own recording onto that cut (metRecordingCut); \`keep\` saves every edge where you placed it and lists such pictures in briefPictures. Your skill says which.`);
export type BriefPicturesChoice = z.infer<typeof BriefPicturesInput>;

/** A flash an edit made that Scarlet closed: `clips` had their edges at `from` and now meet the cut at `to`. */
export interface MetCut { from: number; to: number; seconds: number; clips: string[]; /** The clips were a silent sliver of a few frames and were taken out. */ removed?: true }

/**
 * The ops that move each flash the edit makes onto the cut beside it, unless the save keeps its edges
 * (`briefPictures: "keep"`). At 0:55 of one pass the screen insert ended two
 * frames before the camera cut to the next take, so the camera showed full frame, still looking at the screen, then cut
 * again (2026-11-17); briefPictures reported it and the run left it. The edges that move are those of pictures laid
 * over the edit, when the cut is in the bottom picture and they are silent: the bottom track holds the dialogue's cut
 * and the sound stays as it was. `stable` names the clips an op can reach on the engine (those already in the video and
 * those the edit names by id). A flash that can't be closed that way stays in briefPictures for the run.
 */
/** The most a clip may be slowed to reach a cut beside it: over a few seconds, two or three frames don't show. */
const MAX_STRETCH = 1.1;

/** Whether `clip` actually emits sound on `tl` (respecting track mute, clip volume, and asset audio). */
function isClipAudible(tl: Timeline, clip: PictureClip, assets: ReadonlyMap<string, MediaAsset>): boolean {
  if (clip.kind !== "media" || clip.volume <= 0) return false;
  const asset = assets.get(clip.mediaId);
  if (asset?.hasAudio === false) return false;
  const track = tl.tracks.find(t => t.clips.some(c => c.id === clip.id));
  return !track?.muted;
}

/** Whether extending a clip's `sourceIn` or `sourceOut` outward would pull in frames across a visible scene cut. */
function extensionCrossesCut(
  clip: MediaClip,
  side: "start" | "end",
  newSource: number,
  asset: MediaAsset | undefined,
  canvas: { width: number; height: number } | undefined,
  cuts: ReadonlyMap<string, readonly RecordingCut[]> | undefined,
): boolean {
  if (!canvas || !cuts?.size || clip.freezeFrame) return false;
  const list = cuts.get(clip.mediaId);
  if (!list?.length) return false;
  const source = { width: asset?.width || canvas.width, height: asset?.height || canvas.height };
  for (const cut of list) {
    const cutAt = exactCutTime(cut, asset);
    const eps = cut.exactAt !== undefined ? 1e-4 : 1e-3;
    const crossed = side === "end"
      ? newSource > clip.sourceOut + 1e-5 && cutAt >= clip.sourceOut - eps && cutAt < newSource - eps
      : newSource < clip.sourceIn - 1e-5 && cutAt > newSource + eps && cutAt <= clip.sourceIn + eps;
    if (!crossed) continue;
    const local = (side === "end") !== !!clip.reverse ? Math.max(0, clipDuration(clip) - 1e-4) : 0;
    const area = sourceOnScreen(clip, local, source, canvas);
    if (area && cutShareOf(cut, area) >= CUT_SHOWN) return true;
  }
  return false;
}

/** Try moving `moving` silent clip edges to `to`, returning the resulting timeline and ops if valid and non-overlapping. */
function tryMoveClipEdges(
  tl: Timeline,
  moving: ReadonlyArray<{ clip: PictureClip; side: "start" | "end" }>,
  to: number,
  assets: ReadonlyMap<string, MediaAsset>,
  stable: (clipId: string) => boolean,
  canvas?: { width: number; height: number },
  cuts?: ReadonlyMap<string, readonly RecordingCut[]>,
): { next: Timeline; patches: TimelineOp[] } | undefined {
  const patches: TimelineOp[] = [];
  for (const { clip, side } of moving) {
    if (!stable(clip.id) || isClipAudible(tl, clip, assets)) return undefined;
    if (clip.kind === "color") {
      if (side === "start") {
        if (clip.timelineOut <= to) return undefined;
        patches.push({ op: "updateClip", clipId: clip.id, patch: { timelineIn: to } } as TimelineOp);
      } else {
        if (to <= clip.timelineIn) return undefined;
        patches.push({ op: "updateClip", clipId: clip.id, patch: { timelineOut: to } } as TimelineOp);
      }
      continue;
    }
    const asset = assets.get(clip.mediaId), speed = clip.speed ?? 1;
    const delta = to - (side === "start" ? clip.timelineIn : clipEnd(clip));
    // The rest of the clip shows what it did, as when one is trimmed (`trimHead`, `trimTail`): a reversed clip opens on
    // the end of its source, and a frozen one holds the frame at `sourceIn` however long it is.
    const atEnd = !!clip.freezeFrame || (side === "end") !== !!clip.reverse;
    const sourceIn = atEnd ? clip.sourceIn : sourceAt(clip, to);
    const sourceOut = !atEnd ? clip.sourceOut : clip.freezeFrame ? clip.sourceOut + (side === "end" ? delta : -delta) * speed : sourceAt(clip, to);
    if (sourceOut <= sourceIn) return undefined;
    // The recording has to have the footage the moved edge shows, without crossing a scene cut inside the recording.
    // A rendered graphic (or a clip whose source ends at a scene cut) placed a frame or two short of a cut has nothing
    // clean past its edge: it plays that much slower to reach it instead of leaving a flash or pulling in another scene.
    // At 2:25 and 10:42 of one edit the camera showed for two frames between a graphic and the next take, and the editor
    // saw two fast zooms (2026-12-03).
    const crossesCut = extensionCrossesCut(clip, atEnd ? "end" : "start", atEnd ? sourceOut : sourceIn, asset, canvas, cuts);
    const short = !clip.freezeFrame && (sourceIn < 0 || (!!asset?.duration && sourceOut > asset.duration + 1e-6) || crossesCut);
    const length = clipDuration(clip), reached = length + (side === "end" ? delta : -delta);
    if (short && (reached <= length || reached > length * MAX_STRETCH || !!clip.speedKeyframes?.length || !!clip.reverse)) return undefined;
    const start = side === "start" && { timelineIn: to,
      ...(clip.keyframes?.length && { keyframes: clip.keyframes.map(k => ({ ...k, time: k.time - delta })) }),
      ...(clip.speedKeyframes?.length && { speedKeyframes: clip.speedKeyframes.map(k => ({ ...k, time: k.time - delta })) }) };
    const patch = { ...start, ...(short ? { speed: speed * length / reached } : atEnd ? { sourceOut } : { sourceIn }) };
    patches.push({ op: "updateClip", clipId: clip.id, patch } as TimelineOp);
  }
  if (!patches.length) return undefined;
  let next: Timeline;
  try { next = applyOps(tl, patches); } catch { return undefined; }
  const moved = new Set(moving.map(e => e.clip.id));
  const overlaps = next.tracks.some(track => track.clips.some((c, i) => i > 0 && (moved.has(c.id) || moved.has(track.clips[i - 1]!.id)) &&
    c.timelineIn < clipEnd(track.clips[i - 1]!) - 1e-6));
  return overlaps ? undefined : { next, patches };
}

export function flashesOntoCuts(
  before: Timeline | null,
  after: Timeline,
  media: readonly MediaAsset[],
  canvas: { width: number; height: number; fps?: number },
  stable: (clipId: string) => boolean,
  cuts?: ReadonlyMap<string, readonly RecordingCut[]>,
): { ops: TimelineOp[]; met: MetCut[] } {
  const assets = new Map(media.map(m => [m.id, m]));
  const ops: TimelineOp[] = [], met: MetCut[] = [];
  let tl = after;
  const flashLimit = canvas.fps ? cutSliverLimit(canvas.fps) : FLASH_SECONDS + 1e-3;
  const fullAt = (clip: PictureClip, t: number) => {
    const source = clip.kind === "media"
      ? (() => {
        const asset = assets.get(clip.mediaId);
        return isOpaqueAsset(asset) ? { width: asset.width || canvas.width, height: asset.height || canvas.height } : undefined;
      })()
      : canvas;
    if (!source) return false;
    const local = Math.max(0, Math.min(t - clip.timelineIn, Math.max(0, clipEnd(clip) - clip.timelineIn - 1e-4)));
    return fillsCanvas(clip, local, source, canvas);
  };
  for (const flash of newBriefPictures(before, after, media, canvas, cuts).filter(f => !f.throughFade && !f.recordingCuts?.length && f.seconds <= flashLimit)) {
    // Read as it stands: a clip with a flash at both ends has had its first end moved.
    const tracks = tl.tracks.map((track, order) => ({ track, order })).filter(({ track }) => track.kind === "video" && !track.hidden);
    // The clip edges at each end of the flash, and whether one of them is the bottom picture's. The two ends can be
    // closer than an edge is looked for: a page laid at 355.29, 1.9 ms after its cut, was taken for part of the cut and
    // left there, with a frame of the bare screen recording before it (2026-12-16). So an edge belongs to the nearer end.
    const edgesAt = (t: number, other: number) => tracks.flatMap(({ track, order }) => track.clips.flatMap(clip => (clip.kind !== "media" && clip.kind !== "color") || clip.enabled === false ? [] :
      ([["start", clip.timelineIn], ["end", clipEnd(clip)]] as const).filter(([, at]) => near(at, t, 0.002) && Math.abs(at - t) <= Math.abs(at - other)).map(([side, at]) => ({ clip, side, order, at }))));
    const bottom = Math.min(...tracks.filter(({ track }) => track.clips.some(c => c.enabled !== false && c.timelineIn <= flash.from + 0.002 && clipEnd(c) >= flash.to - 0.002)).map(t => t.order));
    const atFrom = edgesAt(flash.from, flash.to), atTo = edgesAt(flash.to, flash.from);
    // Ordered list of safe edge-move or sliver-removal attempts to close this 1–3 frame flash.
    type Attempt = { kind: "move"; moving: ReturnType<typeof edgesAt>; to: number } | { kind: "remove"; clips: PictureClip[] };
    const attempts: Attempt[] = [];
    // A card's edge goes onto the cut beneath it, with whatever else changes above on the card's own frame. The two can be
    // a millisecond apart, so each is told by its clip and not by its time.
    const own = flash.card ? [...atFrom, ...atTo].find(e => e.clip.id === flash.card) : undefined;
    const beneath = own && [...atFrom, ...atTo].filter(e => e.order < own.order && !near(e.at, own.at, 1e-4)).sort((a, b) => b.order - a.order)[0];
    if (own && beneath) {
      attempts.push({ kind: "move", moving: [...new Map([...atFrom, ...atTo].filter(e => e.order > beneath.order && near(e.at, own.at, 1e-4))
        .map(e => [`${e.clip.id}|${e.side}`, e])).values()], to: beneath.at });
      attempts.push({ kind: "move", moving: [own], to: beneath.at });
    } else if (atTo.some(e => e.order === bottom) && atFrom.length && atFrom.every(e => e.order !== bottom)) {
      const to = atTo.find(e => e.order === bottom)?.at;
      if (to !== undefined) attempts.push({ kind: "move", moving: atFrom, to });
    } else if (atFrom.some(e => e.order === bottom) && atTo.length && atTo.every(e => e.order !== bottom)) {
      const to = atFrom.find(e => e.order === bottom)?.at;
      if (to !== undefined) attempts.push({ kind: "move", moving: atTo, to });
    } else {
      // An inset above a full-screen overlay (such as a camera in the corner over a screen capture) that starts
      // or ends a frame or two past the overlay's edge snaps onto that full-screen edge too.
      const insetOverOverlay = (insetEdges: ReturnType<typeof edgesAt>, overlayEdges: ReturnType<typeof edgesAt>) => {
        const anchor = overlayEdges.find(e => fullAt(e.clip, e.at));
        if (!anchor || !insetEdges.length) return undefined;
        return insetEdges.every(e => e.order > anchor.order && !fullAt(e.clip, e.at)) ? anchor.at : undefined;
      };
      const ontoFrom = insetOverOverlay(atTo, atFrom);
      const ontoTo = ontoFrom === undefined ? insetOverOverlay(atFrom, atTo) : undefined;
      if (ontoFrom !== undefined) {
        attempts.push({ kind: "move", moving: atTo, to: ontoFrom });
      } else if (ontoTo !== undefined) {
        attempts.push({ kind: "move", moving: atFrom, to: ontoTo });
      } else if (Number.isFinite(bottom) && atFrom.length && atTo.length &&
        atFrom.every(e => e.order > bottom) && atTo.every(e => e.order > bottom)) {
        // A 1–3 frame stray upper-track clip sliver (same clip starts at `from` and ends at `to`) is removed
        // if an opaque picture fills the frame underneath.
        const fromIds = new Set(atFrom.map(e => e.clip.id));
        const toIds = new Set(atTo.map(e => e.clip.id));
        const sameSliver = atFrom.every(e => e.side === "start") && atTo.every(e => e.side === "end") &&
          fromIds.size === toIds.size && [...fromIds].every(id => toIds.has(id));
        if (sameSliver) {
          attempts.push({ kind: "remove", clips: atFrom.map(e => e.clip) });
        } else if (atFrom.some(e => e.side === "end" && fullAt(e.clip, e.at)) &&
          atTo.some(e => e.side === "start" && fullAt(e.clip, e.at))) {
          // Brief camera gap between two upper-track full-screen overlays (e.g. B-roll -> 2 frames of camera -> B-roll/graphic):
          // extend the outgoing overlay to meet the incoming start first, or pull the incoming start back as fallback.
          attempts.push({ kind: "move", moving: atFrom, to: atTo[0]!.at });
          attempts.push({ kind: "move", moving: atTo, to: atFrom[0]!.at });
        } else {
          // Brief overhang between two stacked upper-track full-screen overlays (e.g. B-roll peeks 1–3 frames past a higher graphic).
          const topFrom = Math.max(-1, ...atFrom.filter(e => fullAt(e.clip, e.at)).map(e => e.order));
          const topTo = Math.max(-1, ...atTo.filter(e => fullAt(e.clip, e.at)).map(e => e.order));
          if (topFrom > topTo && topTo >= 0) {
            attempts.push({ kind: "move", moving: atTo, to: atFrom[0]!.at });
            attempts.push({ kind: "move", moving: atFrom, to: atTo[0]!.at });
          } else if (topTo > topFrom && topFrom >= 0) {
            attempts.push({ kind: "move", moving: atFrom, to: atTo[0]!.at });
            attempts.push({ kind: "move", moving: atTo, to: atFrom[0]!.at });
          }
        }
      }
    }
    for (const attempt of attempts) {
      if (attempt.kind === "remove") {
        if (attempt.clips.some(c => !stable(c.id) || isClipAudible(tl, c, assets))) continue;
        const patches: TimelineOp[] = attempt.clips.map(c => ({ op: "removeClip", clipId: c.id }));
        let next: Timeline;
        try { next = applyOps(tl, patches); } catch { continue; }
        if (!fillsFrame(next, media, canvas, (flash.from + flash.to) / 2)) continue;
        if (briefPictures(next, media, canvas, flashLimit, cuts, true).some(f => near(f.from, flash.from, 0.002) || near(f.to, flash.to, 0.002))) continue;
        tl = next;
        ops.push(...patches);
        met.push({ from: flash.from, to: flash.to, seconds: flash.seconds, clips: attempt.clips.map(c => c.id), removed: true });
        break;
      }
      // Kept only if no moved clip now overlaps another on its track and the flash is gone. Audio joins overlap on purpose.
      const moved = tryMoveClipEdges(tl, attempt.moving, attempt.to, assets, stable, canvas, cuts);
      if (!moved || briefPictures(moved.next, media, canvas, flashLimit, cuts, true).some(f => near(f.from, flash.from, 0.002) || near(f.to, flash.to, 0.002))) continue;
      tl = moved.next;
      ops.push(...moved.patches);
      met.push({ from: flash.from, to: flash.to, seconds: flash.seconds, clips: attempt.moving.map(e => e.clip.id) });
      break;
    }
  }
  return { ops, met };
}

/** How to put a moved edge back: saved again without `keep`, it is moved again. */
const KEEP_EDGES = "If it cut into the wrong moment or looks abrupt, place the edge where you want it and save with briefPictures: \"keep\", which leaves every edge of that save as placed: saved without it, the edge is moved onto the cut again.";

export const MET_CUT_NEXT = `Each stretch in metCut showed a picture for a few frames between two others: Scarlet moved the listed ` +
  "clips' edges onto the cut beside it, so the shot over it now changes on that cut (one marked `removed` was a silent sliver of a few frames on its own, and was taken out). Check the before/at-cut pictures below and watch a short stretch across the snapped cut (with watch_video or watch, using slow up to 30 for frame-by-frame playback) to confirm the moved cut plays cleanly and makes sense. " + KEEP_EDGES;

/** An insert's edge Scarlet moved onto a cut in its recording: it was at `from` and is now at `to`, on `source` seconds of the recording. */
export interface MetRecordingCut { from: number; to: number; seconds: number; clips: string[]; source: number }

/**
 * The ops that move an insert's edge onto a cut in its recording when what it shows between them plays under a second. A pass laid a
 * screen insert that started on the game's menu and switched to the game 0.45 s later, and others that ended a moment
 * after the recording switched to a search page or scrolled, so the viewer saw a picture for a moment between two
 * others (2026-11-18). briefPictures told the run with the cut's time, and its next pass left five of them: it frames
 * from a few frames and never sees the switch. The editor: "it should never do that". So unless the save keeps its edges
 * (`briefPictures: "keep"`, for an editor whose skill wants such a picture), the edge goes onto the cut, and every picture's edge at
 * that time goes with it (the camera inset beside the screen, the next insert, the camera's change of framing), so the
 * change of picture is then the recording's own cut. A run of brief pictures at the edge goes with it, as at 1:20 of
 * that pass, where the reply showed, then another window for 0.87 s, then the reply for 0.33 s: the insert ends where
 * the recording first switched. The sound stays as it was: an audible clip's edge doesn't move, and a picture of a
 * recording that is heard (the camera, or its inset) moves only where it plays straight on into the clip beside it or
 * gives up time with no clip after it to fill in, since the speaker's lips would otherwise show words cut from the
 * sound. Only the insert's tail goes: one that would lose as much as it keeps is mostly brief pictures (a game whose
 * view swings round reads as cuts too), and what plays there is the run's call. An edge that can't move, or whose move
 * would leave a brief picture or the empty background where it lands, or uncover a jump within a second of there, stays in
 * briefPictures for the run.
 */
export function edgesOntoRecordingCuts(before: Timeline | null, after: Timeline, media: readonly MediaAsset[], canvas: { width: number; height: number; fps?: number },
  cuts: ReadonlyMap<string, readonly RecordingCut[]>, stable: (clipId: string) => boolean, fresh: ReadonlySet<string> = new Set()): { ops: TimelineOp[]; met: MetRecordingCut[] } {
  const assets = new Map(media.map(m => [m.id, m]));
  const sliverLimit = canvas.fps ? cutSliverLimit(canvas.fps) : FLASH_SECONDS + 1e-3;
  const ops: TimelineOp[] = [], met: MetRecordingCut[] = [];
  const heard = new Set(after.tracks.flatMap(track => track.clips.flatMap(c => c.kind === "media" && c.volume > 0 && !track.muted &&
    (track.kind === "audio" || assets.get(c.mediaId)?.hasAudio !== false) ? [c.mediaId] : [])));
  let tl = after;
  const flashes = newBriefPictures(before, after, media, canvas, cuts, fresh).filter(f => f.recordingCuts?.length);
  const isCut = (t: number) => flashes.some(f => f.recordingCuts!.some(c => near(c.at, t, 0.002)));
  const done: number[] = [];
  for (const flash of flashes) {
    // The flash's clip edge, at one end, with a cut in the recording at the other.
    const side = !isCut(flash.to) && isCut(flash.from) ? "end" : !isCut(flash.from) && isCut(flash.to) ? "start" : undefined;
    if (!side) continue;
    const edge = side === "end" ? flash.to : flash.from;
    if (done.some(t => near(t, edge, 0.002))) continue;
    // Brief pictures in a row from the edge inward, each from one cut in the recording to the next.
    const targets: number[] = [side === "end" ? flash.from : flash.to];
    for (;;) {
      const last = targets.at(-1)!;
      const next = flashes.find(f => side === "end" ? near(f.to, last, 0.002) && isCut(f.from) : near(f.from, last, 0.002) && isCut(f.to));
      const at = next && (side === "end" ? next.from : next.to);
      if (at === undefined || targets.some(t => near(t, at, 0.002))) break;
      targets.push(at);
    }
    const edges = tl.tracks.flatMap(track => track.kind !== "video" || track.hidden ? [] : track.clips.flatMap(clip => clip.kind !== "media" ? [] :
      ([["start", clip.timelineIn], ["end", clipEnd(clip)]] as const).filter(([, at]) => near(at, edge, 0.002)).map(([end]) => ({ clip, end, track: track.id }))));
    const playsOn = (e: (typeof edges)[number]) => edges.some(o => o.track === e.track && o.end !== e.end && o.clip.mediaId === e.clip.mediaId &&
      (o.clip.speed ?? 1) === (e.clip.speed ?? 1) && near(e.end === "end" ? e.clip.sourceOut : e.clip.sourceIn, o.end === "end" ? o.clip.sourceOut : o.clip.sourceIn, 0.002));
    const mated = (e: (typeof edges)[number]) => edges.some(o => o.track === e.track && o.end !== e.end);
    for (const to of targets.reverse()) {
      // A heard recording's picture keeps its edge unless it plays straight on, or only gives up time with nothing to fill in after it.
      const moving = edges.filter(e => !heard.has(e.clip.mediaId) || playsOn(e) || (!mated(e) && (e.end === "end" ? to < edge : to > edge)));
      const holder = moving.find(e => e.clip.id === flash.recordingCuts![0]!.clip);
      if (!holder) continue;
      // Only a tail: an insert that would lose as much as it keeps is mostly brief pictures, and what to show there is the run's call.
      const kept = holder.end === "end" ? to - holder.clip.timelineIn : clipEnd(holder.clip) - to;
      if (Math.abs(edge - to) >= kept) continue;
      // Snap onto the exact source cut frame rather than the millisecond-rounded `flash` timestamp,
      // so trimming `sourceOut` never rounds UP across the cut frame (or `sourceIn` DOWN before it).
      const cut = flashes.flatMap(f => f.recordingCuts!).find(c => near(c.at, to, 0.002))!;
      const rawCut = cuts.get(holder.clip.mediaId)?.find(c => near(c.exactAt ?? c.at, cut.source, 0.002));
      const holderAsset = assets.get(holder.clip.mediaId);
      const exactCutSource = rawCut ? exactCutTime(rawCut, holderAsset) : undefined;
      const exactTo = exactCutSource !== undefined ? sourceToTimeline(holder.clip, exactCutSource) : to;
      const moved = tryMoveClipEdges(tl, moving.map(({ clip, end }) => ({ clip, side: end })), exactTo, assets, stable, canvas, cuts);
      if (moved && fillsFrame(moved.next, media, canvas, (edge + exactTo) / 2) &&
        !briefPictures(moved.next, media, canvas, BRIEF_PICTURE_SECONDS, cuts, true).some(f => near(f.from, exactTo, 0.002) || near(f.to, exactTo, 0.002)) &&
        !uncoversJump(tl, moved.next, media, canvas, edge, exactTo)) {
        tl = moved.next;
        ops.push(...moved.patches);
        done.push(edge);
        met.push({ from: round3(edge), to: round3(exactTo), seconds: round3(Math.abs(edge - exactTo)), clips: moving.map(e => e.clip.id), source: cut.source });
        break;
      }
      // If moving the timeline edge onto the recording cut is blocked (e.g. a touching graphic or camera cut can't move,
      // or shortening would open a brief camera flash), a wrong-scene sliver of a few frames is trimmed off the source
      // while the timeline edge stays put, the clip playing imperceptibly slower (<= MAX_STRETCH) to fill those frames.
      // A longer wrong-scene stretch would need a visible slowdown: it stays in briefPictures for the run.
      const tail = Math.abs(edge - exactTo);
      if (exactCutSource !== undefined && tail <= sliverLimit && stable(holder.clip.id) && !isClipAudible(tl, holder.clip, assets) &&
        !holder.clip.speedKeyframes?.length && !holder.clip.reverse && !holder.clip.freezeFrame) {
        const origSpan = holder.clip.sourceOut - holder.clip.sourceIn;
        const keptSpan = holder.end === "end" ? exactCutSource - holder.clip.sourceIn : holder.clip.sourceOut - exactCutSource;
        if (keptSpan > 0 && origSpan / keptSpan <= MAX_STRETCH) {
          const patch = {
            ...(holder.end === "end" ? { sourceOut: exactCutSource } : { sourceIn: exactCutSource }),
            speed: (holder.clip.speed ?? 1) * (keptSpan / origSpan),
          };
          const anchoredOp = { op: "updateClip", clipId: holder.clip.id, patch } as TimelineOp;
          let next: Timeline | undefined;
          try { next = applyOps(tl, [anchoredOp]); } catch { next = undefined; }
          if (next && !briefPictures(next, media, canvas, BRIEF_PICTURE_SECONDS, cuts).some(f =>
            f.recordingCuts?.some(c => c.clip === holder.clip.id && near(c.at, to, 0.002)))) {
            tl = next;
            ops.push(anchoredOp);
            done.push(edge);
            met.push({ from: round3(edge), to: round3(edge), seconds: round3(Math.abs(edge - exactTo)), clips: [holder.clip.id], source: cut.source });
            break;
          }
        }
      }
    }
  }
  return { ops, met };
}

/** Whether opaque recordings and pictures fill the whole video at `t`, so no empty background (or plain color) shows. */
function fillsFrame(tl: Timeline, media: readonly MediaAsset[], canvas: { width: number; height: number }, t: number) {
  const assets = new Map(media.map(m => [m.id, m]));
  return coverCanvas(tl.tracks.flatMap(track => track.kind !== "video" || track.hidden ? [] : track.clips.flatMap(clip => {
    if (clip.kind !== "media" || clip.enabled === false || !(clip.timelineIn <= t && t < clipEnd(clip))) return [];
    const asset = assets.get(clip.mediaId);
    if (!isOpaqueAsset(asset)) return [];
    const box = hiddenCanvasBox(clip, t - clip.timelineIn, { width: asset.width || canvas.width, height: asset.height || canvas.height }, canvas);
    return box ? [box] : [];
  })));
}

/**
 * Whether an edge moved from `from` to `to` uncovers a jump less than a second from where it lands: a recording under it
 * cuts to another moment of itself at the same framing. briefPictures counts the two as one picture, so it says nothing of
 * a jump just before or after the insert. One further off is a cut like any other.
 */
function uncoversJump(before: Timeline, after: Timeline, media: readonly MediaAsset[], canvas: { width: number; height: number }, from: number, to: number) {
  const jumps = (tl: Timeline) => {
    const { picture, same } = pictureChanges(tl, media, canvas);
    return (t: number) => picture(t - 1e-3).some(a => picture(t + 1e-3).some(b => a.order === b.order && a.clip !== b.clip && same([a], [b]) &&
      a.clip.kind === "media" && b.clip.kind === "media" && Math.abs(sourceAt(b.clip, t) - sourceAt(a.clip, t)) > 0.05));
  };
  const was = jumps(before), is = jumps(after);
  return after.tracks.some(track => track.clips.some(({ timelineIn: t }) =>
    t >= Math.min(from, to) - 0.002 && t <= Math.max(from, to) + 0.002 && !near(t, to, 0.002) &&
    Math.abs(t - to) < BRIEF_PICTURE_SECONDS - 1e-6 && is(t) && !was(t)));
}

export const MET_RECORDING_CUT_NEXT = "Each edge in metRecordingCut ran past a cut in its recording by pictures that each played under a second, " +
  "so the viewer saw them for a moment before the picture changed again: Scarlet moved the listed clips' edges from `from` to `to`, onto the recording's cut " +
  "at `source` seconds of it, so the picture now changes there. Check the before/at-cut pictures below and watch a short stretch across the snapped cut (with watch_video or watch, using slow up to 30 for frame-by-frame playback) to confirm the moved cut plays cleanly and makes sense. " + KEEP_EDGES;

/** Graphics that fade out or drop off within this window before a visible cut are reported so they survive until the cut. */
export const GRAPHIC_CUT_GAP_SECONDS = 1;
/** Short graphics up to this length that straddle an underlying cut are transition stings (like wipes), not content graphics fading out before a cut. */
const STING_MAX_SECONDS = 1.5;

/** A graphic or image clip that fades out or ends right before a visible cut instead of surviving until the cut. */
export interface GraphicEndBeforeCut {
  clip: string;
  mediaId: string;
  graphicEnd: number;
  cutAt: number;
  gap: number;
  fade?: "clip" | "graphic" | "both";
  videoFadeOut?: number;
}

export interface GraphicHoldsDuringReturn {
  clip: string;
  mediaId: string;
  graphicEnd: number;
  moveFrom: number;
  moveTo: number;
  underClip: string;
  underMediaId: string;
}

interface UnderlyingFramingExit {
  moveFrom: number;
  moveTo: number;
  underClip: string;
  underMediaId: string;
}

function collectGraphicExitContext(
  timeline: Timeline,
  media: readonly MediaAsset[],
  canvas: { width: number; height: number },
) {
  const assets = new Map(media.map(m => [m.id, m]));
  const opaqueLayers: Layer[] = [];
  const graphics: Array<{ clip: MediaClip; order: number; asset: MediaAsset; start: number; end: number }> = [];
  let timelineEnd = 0;

  for (let order = 0; order < timeline.tracks.length; order++) {
    const track = timeline.tracks[order]!;
    if (track.kind !== "video" || track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false) continue;
      const cEnd = clipEnd(clip);
      if (cEnd > timelineEnd) timelineEnd = cEnd;
      if (clip.kind !== "media" || clip.opacity <= 0) continue;
      const asset = assets.get(clip.mediaId);
      if (!asset) continue;
      if (isOpaqueAsset(asset)) {
        opaqueLayers.push({ clip, order, source: { width: asset.width || canvas.width, height: asset.height || canvas.height } });
      }
      // A saved shot's shade already meets the cut settled (createShots).
      if ((asset.kind === "graphic" || asset.kind === "image") && !clip.shot?.fixed) {
        // A held tail carrying the same picture offscreen is one continuous
        // appearance. Judge its exit on the tail, not at the internal split.
        const prev = graphics.at(-1);
        if (clip.freezeFrame && prev?.order === order && prev.clip.mediaId === clip.mediaId &&
            !prev.clip.videoFadeOut && !clip.videoFadeIn && !clip.transitionIn &&
            near(prev.end, clip.timelineIn, 1e-6) && near(prev.clip.sourceOut, clip.sourceIn, 1e-6)) {
          prev.clip = clip;
          prev.end = cEnd;
        } else {
          graphics.push({ clip, order, asset, start: clip.timelineIn, end: cEnd });
        }
      }
    }
  }

  opaqueLayers.sort((a, b) => b.order - a.order);
  const opaqueEnds = opaqueLayers.map(l => clipEnd(l.clip));
  const span = Math.max(timelineEnd, 1e-3) / Math.max(1, opaqueLayers.length);
  const slots = Math.max(1, opaqueLayers.length);
  const slotOf = (t: number) => Math.min(slots - 1, Math.max(0, Math.floor(t / span) || 0));
  const bySlot: number[][] = Array.from({ length: slots }, () => []);
  opaqueLayers.forEach((l, i) => {
    for (let s = slotOf(l.clip.timelineIn), last = slotOf(opaqueEnds[i]!); s <= last; s++) bySlot[s]!.push(i);
  });

  function pictureBelow(t: number, maxOrder: number): Shown[] {
    if (t < 0 || t >= timelineEnd) return [];
    const shown: Shown[] = [], hidden: Box[] = [];
    for (const i of bySlot[slotOf(t)]!) {
      const { clip, order, source } = opaqueLayers[i]!;
      if (order >= maxOrder || !(clip.timelineIn <= t && t < opaqueEnds[i]!)) continue;
      const box = pictureBox(clip, t - clip.timelineIn, source, canvas);
      if (box[2] <= 0 || box[3] <= 0 || box[0] >= 1 || box[1] >= 1) continue;
      shown.push({ clip, order, box });
      const hides = hiddenCanvasBox(clip, t - clip.timelineIn, source, canvas, box);
      if (hides) hidden.push(hides);
      if (hides && coverCanvas(hidden)) break;
    }
    return shown;
  }

  const isHardCutToIncomingOpaque = (first: number, clip: MediaClip, gOrder: number): boolean =>
    opaqueLayers.some(l =>
      l.order >= gOrder &&
      l.clip.id !== clip.id &&
      near(l.clip.timelineIn, first, 0.002) &&
      !l.clip.transitionIn &&
      !clipFadesIn(l.clip, assets.get(l.clip.mediaId)) &&
      fillsCanvas(l.clip, 0, l.source, canvas));

  /**
   * Detects when a transparent or partial-frame overlay (such as a 1/3 side-rail card or floating screenshot) ends
   * while the underlying camera smoothly animates back to full screen or away from a shifted/split layout.
   */
  function findUnderlyingFramingExit(entry: typeof graphics[number]): UnderlyingFramingExit | null {
    const { clip, order, asset, end: gEnd } = entry;
    const clipDur = gEnd - entry.start;
    if (clipDur <= STING_MAX_SECONDS || gEnd >= timelineEnd - 0.05) return null;
    if (isOpaqueAsset(asset)) {
      const src = { width: asset.width || canvas.width, height: asset.height || canvas.height };
      const localEnd = Math.max(0, gEnd - clip.timelineIn - 1e-3);
      if (fillsCanvas(clip, localEnd, src, canvas)) return null;
    }
    if (isHardCutToIncomingOpaque(gEnd, clip, order)) return null;

    const minMoveStart = entry.start + Math.min(0.25, clipDur * 0.25);
    for (let i = 0; i < opaqueLayers.length; i++) {
      const l = opaqueLayers[i]!;
      if (l.order >= order) continue;
      const lEnd = opaqueEnds[i]!;
      if (l.clip.timelineIn >= gEnd - 0.02 || lEnd <= Math.max(clip.timelineIn, gEnd - 2.0)) continue;
      const kfs = [...(l.clip.keyframes ?? [])].sort((a, b) => a.time - b.time);
      if (kfs.length < 2) continue;
      const times = [...new Set(kfs.map(k => k.time))];
      for (let j = 0; j < times.length - 1; j++) {
        const localA = times[j]!, localB = times[j + 1]!;
        const holdAll = kfs.filter(k => Math.abs(k.time - localA) < 1e-6).every(k => (k.ease ?? "linear") === "hold");
        if (holdAll) continue;
        const moveFrom = l.clip.timelineIn + localA;
        const moveTo = l.clip.timelineIn + localB;
        const moveDur = moveTo - moveFrom;
        if (moveDur <= 0.05 || moveDur > 2.5) continue;
        if (moveFrom < minMoveStart || moveFrom >= gEnd - 0.05 || gEnd - moveFrom > 2.5) continue;
        if (moveTo < gEnd - 1.2 || moveTo > gEnd + 1.0) continue;

        const ovStart = Math.max(moveFrom, l.clip.timelineIn, clip.timelineIn);
        const ovEnd = Math.min(moveTo, lEnd, gEnd);
        if (ovEnd <= ovStart + 1e-4) continue;
        if (!pictureBelow((ovStart + ovEnd) / 2, order).some(s => s.clip.id === l.clip.id)) continue;

        const boxA = pictureBox(l.clip, localA, l.source, canvas);
        const boxB = pictureBox(l.clip, localB, l.source, canvas);
        const wA = Math.max(1e-4, boxA[2] - boxA[0]), wB = Math.max(1e-4, boxB[2] - boxB[0]);
        const cxA = (boxA[0] + boxA[2]) / 2, cyA = (boxA[1] + boxA[3]) / 2;
        const cxB = (boxB[0] + boxB[2]) / 2, cyB = (boxB[1] + boxB[3]) / 2;
        const maskA = maskRectAt(l.clip, localA), maskB = maskRectAt(l.clip, localB);
        const zoomOut = wB <= wA * 0.96;
        const shifted = Math.abs(cxB - cxA) >= 0.04 || Math.abs(cyB - cyA) >= 0.04;
        const maskMoved = Boolean(maskA) !== Boolean(maskB)
          || (maskA !== null && maskB !== null && maskA.some((v, idx) => Math.abs(v - maskB[idx]!) >= 0.03));
        if (!zoomOut && !shifted && !maskMoved) continue;

        return {
          moveFrom: round3(moveFrom),
          moveTo: round3(moveTo),
          underClip: l.clip.id,
          underMediaId: l.clip.mediaId,
        };
      }
    }
    return null;
  }

  return { assets, opaqueLayers, graphics, timelineEnd, pictureBelow, isHardCutToIncomingOpaque, findUnderlyingFramingExit };
}

/**
 * Where a graphic or image fades out (via `videoFadeOut` or a baked-in HTML/CSS/JS exit fade) or ends early right
 * before a visible cut (jump cut, framing/punch-in cut, shot switch, or hard cut to opaque B-roll/screen).
 * A graphic should survive at full presence right up to a hard cut so the cut itself takes it off; short transition
 * stings straddling a cut, mid-shot exits far from any cut, and transparent/partial overlays exiting smoothly during
 * an underlying camera transition back to full screen are left alone.
 */
export function graphicEndsBeforeCut(
  timeline: Timeline,
  media: readonly MediaAsset[],
  canvas: { width: number; height: number },
  existingBrief?: readonly BriefPicture[],
): GraphicEndBeforeCut[] {
  const { opaqueLayers, graphics, timelineEnd, pictureBelow, isHardCutToIncomingOpaque, findUnderlyingFramingExit } =
    collectGraphicExitContext(timeline, media, canvas);
  if (!graphics.length || timelineEnd <= 0.1) return [];

  const crop = (c: MediaClip) => [c.transform?.cropLeft ?? 0, c.transform?.cropTop ?? 0, c.transform?.cropRight ?? 0, c.transform?.cropBottom ?? 0];
  const sameContinuous = (a: Shown[], b: Shown[], tBefore: number, tAfter: number) =>
    a.length === b.length && a.every((x, i) => {
      const y = b[i]!;
      if (x.clip.mediaId !== y.clip.mediaId) return false;
      if (Boolean(x.clip.freezeFrame) !== Boolean(y.clip.freezeFrame)) return false;
      if (!x.box.every((v, k) => near(v, y.box[k]!, 0.003))) return false;
      if (!crop(x.clip).every((v, k) => near(v, crop(y.clip)[k]!, 0.001))) return false;
      if (x.clip === y.clip) return true;
      // A jump cut between two clips of the same recording at the same framing still jumps in source time.
      const jump = Math.abs(sourceAt(y.clip, tAfter) - sourceAt(x.clip, tBefore) - (tAfter - tBefore) * (x.clip.speed ?? 1));
      return jump <= 0.05;
    });

  // Collect every candidate cut edge (clip boundaries and instantaneous hold-keyframe steps) strictly inside the timeline.
  const candidateTimes: number[] = [];
  for (const { clip } of opaqueLayers) {
    const cEnd = clipEnd(clip);
    if (clip.timelineIn > 0.05 && clip.timelineIn < timelineEnd - 0.05) candidateTimes.push(clip.timelineIn);
    if (cEnd > 0.05 && cEnd < timelineEnd - 0.05) candidateTimes.push(cEnd);
    const kfs = (clip.keyframes ?? []).filter(k => !k.mask || Object.keys(k.transform ?? {}).length > 0).sort((a, b) => a.time - b.time);
    const dur = cEnd - clip.timelineIn;
    for (let i = 1; i < kfs.length; i++) {
      if ((kfs[i - 1]!.ease ?? "linear") !== "hold") continue;
      const local = kfs[i]!.time;
      if (local <= 1e-6 || local >= dur - 1e-6) continue;
      const at = clip.timelineIn + local;
      if (at > 0.05 && at < timelineEnd - 0.05) candidateTimes.push(at);
    }
  }
  candidateTimes.sort((a, b) => a - b);
  const cutClusters: Array<[number, number]> = [];
  for (const t of candidateTimes) {
    const last = cutClusters.at(-1);
    if (last && t - last[1] < 1e-3) last[1] = t;
    else cutClusters.push([t, t]);
  }
  if (!cutClusters.length) return [];

  const isUnderlyingCut = (first: number, last: number, maxOrder: number): boolean => {
    const tBefore = first - 1e-4, tAfter = last + 1e-4;
    const before = pictureBelow(tBefore, maxOrder);
    const after = pictureBelow(tAfter, maxOrder);
    if (!before.length || !after.length) return false;
    const blendedBelow = [...before, ...after].some(({ clip }) =>
      (clip.transitionIn && near(clip.timelineIn, first, 0.002)) ||
      (clip.videoFadeIn > 0 && near(clip.timelineIn, first, 0.002)) ||
      (clip.videoFadeOut > 0 && near(clipEnd(clip), last, 0.002)));
    return !blendedBelow && !sameContinuous(before, after, tBefore, tAfter);
  };

  const found: GraphicEndBeforeCut[] = [];
  for (const entry of graphics) {
    const { clip, order, asset, end: gEnd } = entry;
    if (gEnd >= timelineEnd - 0.05) continue;
    const clipDur = gEnd - entry.start;
    // Skip short transition stings (such as stepped wipes) centered across an underlying cut.
    if (clipDur <= STING_MAX_SECONDS && cutClusters.some(([first, last]) =>
      first > entry.start + 0.02 && last < gEnd - 0.02 && isUnderlyingCut(first, last, order))) {
      continue;
    }
    // When an overlay leaves during a smooth underlying camera transition back to full screen (removing a 1/3 or
    // side-shifted layout), it should fade/slide away smoothly rather than holding to the cut.
    if (findUnderlyingFramingExit(entry)) continue;

    const hasClipFade = clip.videoFadeOut > 0;
    const hasGraphicFade = playsGraphicEdge(clip, asset, "out");
    const fades = hasClipFade || hasGraphicFade;

    let cutAt: number | undefined;
    for (const [first, last] of cutClusters) {
      if (fades) {
        if (first < gEnd - 0.05) continue;
        if (first > gEnd + GRAPHIC_CUT_GAP_SECONDS + 1e-6) break;
      } else {
        if (last < gEnd - 0.002) continue;
        if (first >= gEnd + GRAPHIC_CUT_GAP_SECONDS - 1e-6) break;
      }
      if (isUnderlyingCut(first, last, order) || isHardCutToIncomingOpaque(first, clip, order)) {
        // A graphic held to the switch is already on its cut. Don't chase a later cut in the next shot.
        if (fades || first > gEnd + 0.002) cutAt = first;
        break;
      }
    }
    if (cutAt === undefined) continue;

    // Avoid duplicating a finding already covered by briefPictures (e.g. throughFade between two graphics, or a
    // non-fading full-screen graphic before a punch-in cut already reported as a brief picture).
    const alreadyInBrief = existingBrief?.some(b =>
      b.before.includes(clip.id) &&
      near(b.from, gEnd, 0.005) &&
      (b.throughFade
        ? near(b.to, cutAt, 0.05) || (b.from <= cutAt + 0.005 && cutAt <= b.to + 0.005)
        : near(b.to, cutAt, 0.005)));
    if (alreadyInBrief) continue;

    const gap = Math.max(0, round3(cutAt - gEnd));
    const fade: GraphicEndBeforeCut["fade"] = hasClipFade && hasGraphicFade
      ? "both"
      : hasClipFade ? "clip" : hasGraphicFade ? "graphic" : undefined;
    found.push({
      clip: clip.id,
      mediaId: clip.mediaId,
      graphicEnd: round3(gEnd),
      cutAt: round3(cutAt),
      gap,
      ...(fade && { fade }),
      ...(hasClipFade && { videoFadeOut: round3(clip.videoFadeOut) }),
    });
  }

  return found.sort((a, b) => a.graphicEnd - b.graphicEnd || a.cutAt - b.cutAt);
}

/**
 * Where a transparent or partial-frame overlay (such as a 1/3 side-rail card or floating screenshot) stays frozen at
 * full opacity until its final frame while the underlying camera smoothly transitions back to full screen or away from
 * a shifted/split layout, instead of fading/moving away smoothly with that transition.
 */
export function graphicHoldsDuringReturn(
  timeline: Timeline,
  media: readonly MediaAsset[],
  canvas: { width: number; height: number },
): GraphicHoldsDuringReturn[] {
  const { graphics, timelineEnd, findUnderlyingFramingExit } = collectGraphicExitContext(timeline, media, canvas);
  if (!graphics.length || timelineEnd <= 0.1) return [];

  const found: GraphicHoldsDuringReturn[] = [];
  for (const entry of graphics) {
    const { clip, asset, end: gEnd } = entry;
    const move = findUnderlyingFramingExit(entry);
    if (!move) continue;
    const moveDur = move.moveTo - move.moveFrom;
    const hasClipFade = clip.videoFadeOut >= Math.min(0.25, moveDur * 0.4);
    const hasGraphicFade = playsGraphicEdge(clip, asset, "out");
    const lingersPastReturn = gEnd > move.moveTo + 0.25;
    // A keyframed slide can leave at full opacity. Compare positions inside
    // the move so a hard step on the last frame still counts as a hold.
    const source = { width: asset.width || canvas.width, height: asset.height || canvas.height };
    const center = (time: number) => {
      const box = pictureBox(clip, time - clip.timelineIn, source, canvas);
      return (box[0] + box[2]) / 2;
    };
    const until = Math.min(gEnd, move.moveTo);
    const slides = clip.keyframes?.length && Math.abs(center(until - 1e-4) - center(move.moveFrom)) >= 0.03;
    if ((hasClipFade || hasGraphicFade || slides) && !lingersPastReturn) continue;
    found.push({
      clip: clip.id,
      mediaId: clip.mediaId,
      graphicEnd: round3(gEnd),
      ...move,
    });
  }
  return found.sort((a, b) => a.moveFrom - b.moveFrom || a.graphicEnd - b.graphicEnd);
}

/** Graphic fade-outs or early drops before a cut introduced or changed by this save. */
export function newGraphicEndsBeforeCut(
  before: Timeline | null,
  after: Timeline,
  media: readonly MediaAsset[],
  canvas: { width: number; height: number },
): GraphicEndBeforeCut[] {
  const sig = (f: GraphicEndBeforeCut) => `${f.clip}|${f.mediaId}|${f.gap}|${f.fade ?? ""}|${f.videoFadeOut ?? 0}`;
  const hasGraphics = (tl: Timeline) => {
    const assets = new Map(media.map(m => [m.id, m]));
    return tl.tracks.some(t => t.kind === "video" && !t.hidden && t.clips.some(c => {
      if (c.kind !== "media" || c.enabled === false || c.opacity <= 0) return false;
      const kind = assets.get(c.mediaId)?.kind;
      return kind === "graphic" || kind === "image";
    }));
  };
  if (!hasGraphics(after)) return [];
  const beforeBrief = before && hasGraphics(before) ? briefPictures(before, media, canvas, undefined, undefined, true) : undefined;
  const had = new Set(before && hasGraphics(before) ? graphicEndsBeforeCut(before, media, canvas, beforeBrief).map(sig) : []);
  const afterBrief = briefPictures(after, media, canvas, undefined, undefined, true);
  return graphicEndsBeforeCut(after, media, canvas, afterBrief).filter(f => !had.has(sig(f)));
}

/** Overlays staying frozen during an underlying camera return introduced or changed by this save. */
export function newGraphicHoldsDuringReturn(
  before: Timeline | null,
  after: Timeline,
  media: readonly MediaAsset[],
  canvas: { width: number; height: number },
): GraphicHoldsDuringReturn[] {
  const sig = (f: GraphicHoldsDuringReturn) => `${f.clip}|${f.mediaId}|${f.underClip}|${round3(f.moveTo - f.moveFrom)}`;
  const hasGraphics = (tl: Timeline) => {
    const assets = new Map(media.map(m => [m.id, m]));
    return tl.tracks.some(t => t.kind === "video" && !t.hidden && t.clips.some(c => {
      if (c.kind !== "media" || c.enabled === false || c.opacity <= 0) return false;
      const kind = assets.get(c.mediaId)?.kind;
      return kind === "graphic" || kind === "image";
    }));
  };
  if (!hasGraphics(after)) return [];
  const had = new Set(before && hasGraphics(before) ? graphicHoldsDuringReturn(before, media, canvas).map(sig) : []);
  return graphicHoldsDuringReturn(after, media, canvas).filter(f => !had.has(sig(f)));
}

export const GRAPHIC_ENDS_BEFORE_CUT_NEXT =
  "Each entry in graphicEndsBeforeCut is a graphic or image that fades out or ends right before a visible hard cut (`cutAt` in seconds of the edit) with no smooth camera return beneath it. " +
  "A graphic should survive at full presence right up to the cut so the cut itself takes it off: set `videoFadeOut: 0` when `fade` is \"clip\" or \"both\", " +
  "re-render without an exit fade when `fade` is \"graphic\" or \"both\" (pass `fields: { exitDuration: 0 }` on a style template or remove the exit fade in HTML with `basedOn`), " +
  "and extend the clip to `cutAt` when `gap > 0` (re-rendering longer if needed) unless the editor specifically asked for it to exit early.";

export const GRAPHIC_HOLDS_DURING_RETURN_NEXT =
  "Each entry in graphicHoldsDuringReturn is an overlay graphic or image (`clip`, ending at `graphicEnd`) that either stays frozen at full opacity until its final frame or lingers past the end of the underlying camera's smooth return to full screen (`underClip`, `moveFrom`–`moveTo` s). " +
  "If another graphic takes over right away, check whether the camera should stay framed for the switch instead of moving back. " +
  "For a return to camera alone, everything in that layout — the camera return, any backdrop/edge fade or surrounding graphics, and the screenshot/image itself — should exit seamlessly together all at once (never fading out the graphics first and waiting to fade out the image): align `graphicEnd` with `moveTo`. For a sliding panel use matching position keyframes on the whole graphic (see slideExitOption when available). For a fade, match `fields: { exitDuration }` or a static image’s `videoFadeOut` to `moveTo - moveFrom`.";
