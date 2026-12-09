/**
 * Filter-graph optimization analyzers: occlusion culling, shared adjacent AVC
 * reads, and direct-picture pass-through eligibility.
 */
import fs from "node:fs/promises";
import { Transform as TransformSchema, parseColor } from "@scarlet/timeline";
import type { Clip, Effect, MediaAsset, MediaClip, Timeline, TimeRange } from "@scarlet/timeline";
import { effectKind, escapeFilterPath } from "./effects.js";
import { fnum } from "./exec.js";
import { FRAME_SLACK, clipPlacement, fillsFrames, fittedLayerSize, wholeFrameShift, type FrameAspect, type Placement } from "./graphTransform.js";
import { hasIndexedAvc, hasIndexedClock, isQuickTimeAvc, verifiedQuickTimeIndex, isMovingAsset, matchesCanvasFormat, parseRate, sampleAspectRatio, storedAsShown, type FfprobeOutput, type ProbeResult } from "./probe.js";
import type { TransitionMotion } from "./transitions.js";

export interface SharedPictureRead {
  first: MediaClip;
  start: number;
  end: number;
  count: number;
}

/** A dialogue export often reopens the same 4K GOP on both sides of each
 * small deletion. Let nearby frame-aligned shots trim one bounded video read. */
export async function adjacentPictureReads(
  timeline: Timeline,
  range: TimeRange,
  media: Map<string, MediaAsset>,
  fps: number,
  covered: (track: number, placement: Placement) => boolean,
  getProbe: (asset: MediaAsset) => Promise<ProbeResult | undefined>,
  useOriginal?: (clip: MediaClip, asset: MediaAsset, p: Placement, effects?: readonly Effect[]) => Promise<boolean>,
): Promise<Map<MediaClip, SharedPictureRead>> {
  const reads = new Map<MediaClip, SharedPictureRead>();
  for (const [trackIndex, track] of timeline.tracks.entries()) {
    if (track.kind !== "video" || track.hidden) continue;
    if (track.effects?.some(e => e.enabled !== false && effectKind(e.type) !== "audio")) continue;
    let group: SharedPictureRead | undefined;
    for (const clip of track.clips) {
      if (clip.kind !== "media" || clip.enabled === false || clip.speed !== 1 ||
          clip.reverse || clip.freezeFrame || clip.speedKeyframes?.length || clip.sphericalCamera) continue;
      const p = clipPlacement(clip, range, 0.5 / fps);
      const asset = media.get(clip.mediaId);
      if (!p || covered(trackIndex, p) || !asset || (!hasIndexedAvc(asset) && !isQuickTimeAvc(asset)) ||
          asset.fps !== fps || (asset.width ?? 0) * (asset.height ?? 0) < 1920 * 1080) continue;
      const first = (clip.sourceIn + p.local0) * fps, last = first + p.vis * fps;
      const start = Math.round(first), end = Math.round(last);
      if (Math.abs(start - first) > 1e-6 || Math.abs(end - last) > 1e-6) continue;
      // A prepared copy or moving transition separates the runs on either side.
      if (useOriginal && !await useOriginal(clip, asset, p, track.effects)) {
        group = undefined;
        continue;
      }
      if (group && group.first.mediaId === clip.mediaId && start >= group.end && start - group.end <= 1.5 * fps &&
          end - group.start <= Math.min(10 * fps, 300) && group.count < 6) {
        group.end = end;
        group.count++;
        reads.set(group.first, group);
        reads.set(clip, group);
      } else {
        group = { first: clip, start, end, count: 1 };
      }
    }
  }
  // Verify candidate inputs once, including imports from before the catalog
  // recorded relative video origins. A lone or distant shot needs no probe.
  const rejected = new Set<string>();
  for (const id of new Set(Array.from(reads.keys(), clip => clip.mediaId))) {
    const asset = media.get(id)!, source = await getProbe(asset);
    const verified = hasIndexedAvc(asset) ? hasIndexedClock(source, fps) : verifiedQuickTimeIndex(asset, source);
    if (!verified) rejected.add(id);
  }
  if (rejected.size) for (const clip of reads.keys()) if (rejected.has(clip.mediaId)) reads.delete(clip);
  return reads;
}

/** Rule out an inset, fade, or transparent overlay before opening a potentially large original
 * just to check coverage. Its picture may already be entirely available from a preview copy. */
function coverScale(clip: Clip, p: Placement, trackEffects?: readonly Effect[]) {
  if (clip.kind !== "media" && clip.kind !== "color") return;
  if (clip.opacity < 1 || clip.mask || (clip.blendMode && clip.blendMode !== "normal")) return;
  if (trackEffects?.some(effect => effect.enabled !== false && effectKind(effect.type) !== "audio")) return;
  if (clip.kind === "media") {
    if (clip.keyframes?.length || clip.reverse || clip.freezeFrame || clip.speedKeyframes?.length || clip.sphericalCamera) return;
    if (clip.effects.some(effect => effect.enabled && effectKind(effect.type) !== "audio")) return;
    if (clip.videoFadeIn > p.local0 + 1e-9) return;
    if (clip.videoFadeOut > 0 && p.local0 + p.vis > p.clipDur - clip.videoFadeOut - 1e-9) return;
  }
  const tf = TransformSchema.parse(clip.transform ?? {});
  if (tf.scale < 1 || tf.rotation || tf.cropLeft || tf.cropRight || tf.cropTop || tf.cropBottom ||
      tf.cornerRadius || tf.borderWidth || tf.shadow || tf.x || tf.y) return;
  return tf.scale;
}

/** The opaque layer must also cover the full duration and fitted canvas. */
function coversCanvas(
  clip: Clip,
  p: Placement,
  asset: MediaAsset | undefined,
  W: number,
  H: number,
  scale: number,
  picture?: ProbeResult,
  frameAspect?: FrameAspect,
  checkFrames = false,
): boolean {
  if (clip.kind === "color") {
    const color = parseColor(clip.color);
    if (!color || color.alpha < 1) return false;
    const { w, h } = fittedLayerSize(W, H, W, H, scale);
    return w >= W && h >= H;
  }
  if (clip.kind !== "media" || !asset || (asset.kind !== "video" && asset.kind !== "image" && asset.kind !== "graphic") ||
      asset.hasAlpha !== false || !asset.width || !asset.height) return false;
  const moving = asset.kind === "video" || (asset.kind === "graphic" && isMovingAsset(asset));
  // Overlay passes the lower layers through once a source runs out of pictures.
  if (moving) {
    const sourceStart = clip.sourceIn + p.local0 * clip.speed;
    const sourceEnd = sourceStart + p.vis * clip.speed;
    if (picture?.videoStart === undefined || picture.hasAlpha || !asset.duration || sourceStart < picture.videoStart - 1e-6 ||
        sourceEnd > asset.duration + 1e-6) return false;
    if (picture.videoDuration ? sourceEnd > picture.videoStart + picture.videoDuration + 1e-6 : !checkFrames) return false;
  }
  // A still renders with square pixels (`setsar=1`), as image viewers show it.
  const sar = !moving ? 1 : sampleAspectRatio(picture);
  const { w, h } = fittedLayerSize(asset.width * sar, asset.height, W, H, scale, frameAspect);
  return w >= W && h >= H;
}

/** Keep the exact same half-open rounded window in the compositor and its coverage check.
 * Both start and end test `FRAME_SLACK` early (`[pos - FRAME_SLACK, pos + vis - FRAME_SLACK)`), so two layers
 * meeting at any cut — including one up to 1 ms past a frame tick — partition every frame with no overlap or gap. */
export function overlayWindow(p: Placement) {
  const start = fnum(p.pos - FRAME_SLACK), end = fnum(p.pos + p.vis - FRAME_SLACK);
  return { start, end, enable: `gte(t,${start})*lt(t,${end})` };
}

function plainRateConversion(clip: Clip, asset: MediaAsset | undefined, fps: number): clip is MediaClip {
  return clip.kind === "media" && asset?.kind === "video" && asset.previewClock?.videoStart === 0 && clip.sourceIn >= 0 &&
    clip.speed === 1 && !clip.reverse && !clip.freezeFrame && !clip.speedKeyframes?.length && !clip.keyframes?.length &&
    !clip.transform && !clip.mask && !clip.videoFadeIn && !clip.videoFadeOut &&
    (!clip.blendMode || clip.blendMode === "normal") && fillsFrames(clip, asset, fps);
}

/** A plain moving layer whose final filter is fps, on the canvas clock from the start of its placement. */
export function onCanvasClock(clip: Clip, asset: MediaAsset | undefined, fps: number): clip is MediaClip {
  return plainRateConversion(clip, asset, fps) && !clip.sphericalCamera && !clip.effects.length;
}

/**
 * A seek between two source pictures discards the first, then resetting timestamps at the
 * section's first decoded picture starts the frame-rate conversion over. Keep its phase on
 * the clip instead, with no other filter changing the timing.
 */
export function sectionPictureClock(clip: MediaClip, asset: MediaAsset | undefined, p: Placement, fps: number,
  trackEffects?: readonly Effect[]) {
  const rate = asset?.fps;
  if (!rate || clip.effects.some(e => effectKind(e.type) !== "audio") ||
      trackEffects?.some(e => effectKind(e.type) !== "audio")) return;
  // Scarlet draws one picture per tick from zero. Joining the encoded parts can shift timestamps by
  // a fraction of a millisecond, leaving no matching import clock. A seek can then skip a picture.
  // Only use the clock's last-picture hold inside the file, never to fill a genuine overrun.
  const generatedDuration = asset.kind === "graphic" && asset.graphic ? asset.duration : undefined;
  if (generatedDuration !== undefined && clip.sourceOut > generatedDuration + 1e-6) return;
  const clock = asset.previewClock;
  if (clock ? clock.startPts !== 0 || parseRate(clock.frameRate) !== rate : generatedDuration === undefined) return;
  // At a fractional section boundary the graphic may already be showing its final picture.
  // Include the picture that spans the seek, even for a trimmed or retimed animation. Keep
  // the fractional placement until after the speed change, rather than rounding to source ticks.
  if (asset.kind === "graphic" && isMovingAsset(asset) && (!clock || clock.videoStart === 0) &&
      (generatedDuration !== undefined || fillsFrames(clip, asset, fps)) &&
      !clip.reverse && !clip.freezeFrame && !clip.speedKeyframes?.length &&
      !clip.keyframes?.length && !clip.mask && !clip.videoFadeIn && !clip.videoFadeOut) {
    const speed = clip.speed ?? 1;
    const at = clip.sourceIn + p.local0 * speed;
    const start = Math.max(0, Math.floor(at * rate) - 1);
    const end = Math.ceil(Math.min(clip.sourceOut, at + p.vis * speed) * rate - 1e-7);
    if (end <= start) return;
    return { rate, start, end, graphicOffset: p.pos - at / speed };
  }
  if (asset.hasAlpha === false && plainRateConversion(clip, asset, fps)) {
    const position = (p.pos - p.local0) * fps;
    const shift = Math.round(position);
    if (Math.abs(position - shift) <= 1e-6) {
      const origin = Math.ceil(clip.sourceIn * rate - 1e-7);
      // Leave room on both sides for rounded container timestamps and the fps filter's next
      // picture. Keep the read bounded even deep into a long recording.
      const start = Math.max(0, Math.floor(origin + p.local0 * rate) - 2);
      const end = Math.min(Math.ceil(clip.sourceOut * rate - 1e-7), Math.ceil(origin + (p.local0 + p.vis + 1 / fps) * rate) + 1);
      if (end <= origin) return;
      return { rate, origin, start, end, shift };
    }
  }
  // Keep off-grid, cropped/scaled, retimed, or faded video clips on their exact source frame clock
  // across section boundaries so mid-clip seeks never reset timestamps early and pull frames past
  // `clip.sourceOut` (or before `clip.sourceIn`) into the cut.
  if (asset.kind === "video" && clock?.videoStart === 0 && clip.sourceIn >= 0 &&
      !clip.reverse && !clip.freezeFrame && !clip.speedKeyframes?.length &&
      !clip.keyframes?.length && !clip.mask) {
    if (wholeFrameShift(clip, asset, p, fps) !== undefined && clip.sourceIn === 0) return;
    const speed = clip.speed ?? 1;
    const at = clip.sourceIn + p.local0 * speed;
    const needsClock = fillsFrames(clip, asset, fps) || Math.abs(at * rate - Math.round(at * rate)) > 1e-4;
    if (!needsClock) return;
    const minStart = Math.max(0, Math.floor(clip.sourceIn * rate + 1e-4));
    const start = Math.max(0, Math.floor(at * rate) - 2);
    const end = Math.min(Math.ceil(clip.sourceOut * rate - 1e-4), Math.ceil((at + (p.vis + 1 / fps) * speed) * rate) + 1);
    if (end <= minStart || end <= start) return;
    if (clip.videoFadeIn > 0 || clip.videoFadeOut > 0) {
      return { rate, start, minStart, end, clipOffset: -clip.sourceIn / speed, segmentShift: p.pos - p.local0 };
    }
    return { rate, start, minStart, end, offset: p.pos - at / speed };
  }
  return undefined;
}

/**
 * A recording (often Matroska) may have no picture duration. Even a long recording can end a frame early
 * after a fractional seek. Check the actual pictures before accepting a render without the layer below.
 * The final fps filter emits consecutive ticks of the canvas clock. On a separate branch, select just
 * the enabled ticks whose previous or next tick falls outside the same inclusive window as the overlay.
 * Using FFmpeg's own time base (TB) handles fractional cuts and rates exactly as it draws them. Seeing
 * both ends proves the whole window. The branch writes at most two records and discards its frames.
 */
export function checkCoverEdges(p: Placement, width: number, height: number, file: string) {
  const { start, end, enable } = overlayWindow(p);
  const edges = `${enable}*(lt((pts-1)*TB,${start})+gte((pts+1)*TB,${end}))`;
  const key = "scarlet.cover";
  return {
    filter: `select='${edges}',metadata=add:key=${key}:value=1,` +
      `metadata=print:key=${key}:file=${escapeFilterPath(file)}:enable='gte(w,${width})*gte(h,${height})',nullsink`,
    async complete() {
      const log = await fs.readFile(file, "utf8").catch(() => "");
      const ticks = [...log.matchAll(/^frame:\s*\d+\s+pts:\s*(-?\d+)\s+pts_time:/gm)];
      return ticks.length === 2 && ticks[0]![1] !== ticks[1]![1];
    },
  };
}

interface CanvasCover {
  track: number;
  start: number;
  end: number;
  check?: { clip: MediaClip; placement: Placement };
}

/** Collect every opaque full-canvas clip interval on tracks above 0 so lower layers can skip video decode. */
export async function collectCanvasCovers(
  timeline: Timeline,
  range: TimeRange,
  media: Map<string, MediaAsset>,
  W: number,
  H: number,
  fps: number,
  motionsOf: (id: string) => TransitionMotion[],
  verifiedProbe: (asset: MediaAsset) => Promise<ProbeResult | undefined>,
  frameAspect?: FrameAspect,
  verifyEdges = false,
): Promise<CanvasCover[]> {
  const covers: CanvasCover[] = [];
  for (const [trackIndex, track] of timeline.tracks.entries()) {
    if (trackIndex === 0 || track.kind !== "video" || track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false || motionsOf(clip.id).length) continue;
      const p = clipPlacement(clip, range, 0.5 / fps);
      if (!p) continue;
      const scale = coverScale(clip, p, track.effects);
      if (scale === undefined) continue;
      const asset = clip.kind === "media" ? media.get(clip.mediaId) : undefined;
      const moving = !!asset && (asset.kind === "video" || (asset.kind === "graphic" && isMovingAsset(asset)));
      const picture = moving && asset.hasAlpha === false ? await verifiedProbe(asset) : undefined;
      // Only extend the usual duration check for a verified, unrotated, opaque stream on the canvas clock.
      const check = verifyEdges && !picture?.videoDuration && picture?.videoStart === 0 && picture.videoStreamCount === 1 &&
        (picture.videoCodec === "h264" || picture.videoCodec === "hevc") && !picture.hasAlpha && picture.pixFmt === "yuv420p" &&
        !picture.rotation && !picture.displayMatrix &&
        picture.width === asset?.width && picture.height === asset?.height && !track.effects?.length &&
        p.vis >= 2 / fps && onCanvasClock(clip, asset, fps)
        ? { clip, placement: p } : undefined;
      if (coversCanvas(clip, p, asset, W, H, scale, picture, frameAspect, !!check)) {
        covers.push({ track: trackIndex, start: p.pos, end: p.pos + p.vis, check });
      }
    }
  }
  // Check the highest layer first. With three matching cameras the middle one is itself skipped,
  // so it cannot supply proof for the bottom one.
  return covers.reverse();
}

/** Check the layer before its transform. Each shortcut also checks the transform it supports. */
export function opaqueOriginal(clip: MediaClip, asset: MediaAsset, trackEffects?: readonly Effect[]): boolean {
  return asset.kind === "video" && asset.hasAlpha === false && clip.speed === 1 && clip.opacity === 1 &&
    (!clip.blendMode || clip.blendMode === "normal") && !clip.reverse && !clip.freezeFrame && !clip.speedKeyframes?.length &&
    !clip.keyframes?.length && !clip.sphericalCamera && !clip.videoFadeIn && !clip.videoFadeOut && !clip.mask &&
    !clip.effects.some(e => e.enabled !== false && effectKind(e.type) !== "audio") &&
    !trackEffects?.some(e => e.enabled !== false && effectKind(e.type) !== "audio");
}

/** The canvas still supplies the clock and frame tags. Only replace its pixels with an opaque layer of the same size. */
export function opaqueCanvasSource(probe: ProbeResult | undefined, width: number, height: number): boolean {
  if (!probe || probe.videoStreamCount !== 1 || probe.videoCodec !== "h264" || probe.videoCodecTag !== "avc1" ||
      probe.width !== width || probe.height !== height || !storedAsShown(probe) || probe.hasAlpha ||
      probe.pixFmt !== "yuv420p" || probe.color?.hdr || sampleAspectRatio(probe) !== 1) return false;
  const stream = (probe.raw as FfprobeOutput | undefined)?.streams?.find(s => s.codec_type === "video");
  return !!stream && stream.field_order === "progressive" && (!stream.color_range || stream.color_range === "tv") &&
    (!stream.color_space || stream.color_space === "bt709");
}

/** A single opaque original can bypass the compositor when its unmodified frames occupy the entire section. */
export function directExportPicture(clip: MediaClip, p: Placement, asset: MediaAsset, probe: ProbeResult | undefined,
  width: number, height: number, fps: number, duration: number, trackEffects?: readonly Effect[]): boolean {
  if (clip.transform || !opaqueOriginal(clip, asset, trackEffects) || asset.fps !== fps || p.pos !== 0 || Math.abs(p.vis - duration) > 1e-7) return false;
  if (!probe || asset.color?.hdr || probe.color?.hdr || !matchesCanvasFormat(probe) || probe.width !== width || probe.height !== height || probe.videoStreamCount !== 1 ||
      probe.videoCodec !== "h264" || probe.videoCodecTag !== "avc1" || !probe.formatName?.split(",").includes("mov") ||
      probe.previewClock?.startPts !== 0 || probe.videoStart !== 0 || probe.fps !== fps || !probe.videoTimeBase ||
      !probe.videoDuration || !probe.videoFrameCount || Math.abs(probe.videoDuration * fps - probe.videoFrameCount) > 0.001) return false;
  const start = (clip.sourceIn + p.local0) * fps, frames = duration * fps;
  return Math.abs(start - Math.round(start)) < 1e-5 && Math.abs(frames - Math.round(frames)) < 1e-5 &&
    Math.round(start) + Math.round(frames) <= probe.videoFrameCount;
}
