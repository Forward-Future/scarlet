/**
 * Filter-graph optimization analyzers: occlusion culling, shared adjacent AVC
 * reads, and direct-picture pass-through eligibility.
 */
import fs from "node:fs/promises";
import { Transform as TransformSchema, parseColor, sourceOffsetAt, timelineOffsetForSource } from "@scarlet/timeline";
import type { Clip, Effect, MediaAsset, MediaClip, SourceWindow, Timeline, TimeRange } from "@scarlet/timeline";
import { effectKind, escapeFilterPath } from "./effects.js";
import { fnum } from "./exec.js";
import { FRAME_SLACK, clipPlacement, fillsFrames, fittedLayerSize, needsTrimTail, offGrid, wholeFrameShift, type FrameAspect, type Placement } from "./graphTransform.js";
import { PICTURE_EDGE, hair } from "./pictureSeek.js";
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
 * the clip instead, with no other filter changing the timing. Cache keys from before a clip with
 * a grade or another picture effect had such a clock ask for what it was then (`before`).
 */
export function sectionPictureClock(clip: MediaClip, asset: MediaAsset | undefined, p: Placement, fps: number,
  trackEffects?: readonly Effect[], before = false) {
  const rate = asset?.fps, drawn = [...clip.effects, ...trackEffects ?? []].some(e => effectKind(e.type) !== "audio");
  if (!rate || (before && drawn)) return;
  // How far past a picture a cut can seem to be that was made on it.
  const slack = (seconds: number, was = 1e-4) => before ? was : hair(seconds * rate, rate);
  // A read that begins or ends on a picture does so by a hair more or less, wherever an edit left its clip. One picture
  // more to read would be a new cache key for the same picture.
  const down = (n: number) => Math.floor(before ? n : n + 1e-4), up = (n: number, was = 0) => Math.ceil(n - (before ? was : 1e-4));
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
      !clip.keyframes?.length && !clip.mask && !clip.videoFadeIn && !clip.videoFadeOut && !drawn) {
    const speed = clip.speed ?? 1;
    const at = clip.sourceIn + p.local0 * speed;
    const start = Math.max(0, down(at * rate) - 1);
    const end = up(Math.min(clip.sourceOut, at + p.vis * speed) * rate, 1e-7);
    if (end <= start) return;
    return { rate, start, end, graphicOffset: p.pos - at / speed };
  }
  if (asset.hasAlpha === false && plainRateConversion(clip, asset, fps)) {
    const position = (p.pos - p.local0) * fps;
    const shift = Math.round(position);
    if (Math.abs(position - shift) <= 1e-6) {
      const origin = Math.ceil(clip.sourceIn * rate - slack(clip.sourceIn, 1e-7));
      // Leave room on both sides for rounded container timestamps and the fps filter's next
      // picture. Keep the read bounded even deep into a long recording.
      const start = Math.max(0, down(origin + p.local0 * rate) - 2);
      const end = Math.min(Math.ceil(clip.sourceOut * rate - slack(clip.sourceOut, 1e-7)), up(origin + (p.local0 + p.vis + 1 / fps) * rate) + 1);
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
    const minStart = Math.max(0, Math.floor(clip.sourceIn * rate + slack(clip.sourceIn)));
    const start = Math.max(0, down(at * rate) - 2);
    const end = Math.min(Math.ceil(clip.sourceOut * rate - slack(clip.sourceOut)), up((at + (p.vis + 1 / fps) * speed) * rate) + 1);
    if (end <= minStart || end <= start) return;
    // Fades run on the clip's own time, and so does a grade that moves with the picture.
    if (clip.videoFadeIn > 0 || clip.videoFadeOut > 0 || drawn) {
      return { rate, start, minStart, end, clipOffset: -clip.sourceIn / speed, segmentShift: p.pos - p.local0 };
    }
    return { rate, start, minStart, end, offset: p.pos - at / speed };
  }
  return undefined;
}

/** Containers that round every picture's time to a millisecond. */
const MILLISECOND_CLOCKED = /\.(mkv|webm)$/i;

/** Whether a file has a picture on every tick of its rate. Scarlet draws its own graphics so, and some have no saved clock. */
const isSteady = (asset: MediaAsset): boolean =>
  asset.previewClock ? parseRate(asset.previewClock.frameRate) === asset.fps : !!asset.graphic;

/** Whether a read from `start` begins between two pictures of a file, and so with the later one. Its pictures are
 * counted from the first, which comes at `first`. */
export function startsBetween(start: number, first: number, rate: number): boolean {
  const pictures = Math.max(0, start - first) * rate;
  return Math.abs(pictures - Math.round(pictures)) > 1e-4;
}

/** Where to read the picture that shows for all that is left of a clip of a steady recording, or undefined when another
 * begins before its end. A section can start that near the end, and a read from there gives the next picture, from past
 * it. This one is a quarter of a picture early, for a file that rounds its times. The graph and its cache key share this. */
export function shownToEnd(clip: MediaClip, asset: MediaAsset | undefined, p: Placement, win: SourceWindow, first: number): number | undefined {
  const rate = asset?.fps;
  if (!rate || !isMovingAsset(asset) || clip.freezeFrame || clip.reverse || !isSteady(asset) || p.local0 + p.vis < p.clipDur - 1e-6) return undefined;
  const from = (win.start - first) * rate;
  if (from < 0 || Math.ceil(from - 1e-4) < (win.end - first) * rate - 1e-4) return undefined;
  return Math.max(0, first + (Math.floor(from + 1e-4) - 0.25) / rate);
}

/**
 * How often a layer repeats its last picture to reach the end of its clip, or 0. A clip read from between two of its
 * file's pictures begins with the later one, and moving it onto the canvas clock can cost another frame. Its pictures
 * then run out before the last frame it owns, which showed the background or the track beneath. The overlay's window
 * ends the repeats at the cut, and a clip that outlasts its file has none: that gap is real. The graph and its cache
 * key share this. `split`: the range is cut into sections later, and each can start between two pictures.
 */
export function heldPictures(clip: MediaClip, asset: MediaAsset | undefined, p: Placement, win: SourceWindow, fps: number,
  clock: ReturnType<typeof sectionPictureClock>, split = false, first = asset?.previewClock?.videoStart ?? 0): number {
  if (!asset || !isMovingAsset(asset) || clip.freezeFrame || (asset.duration !== undefined && win.end > asset.duration + 1e-6)) return 0;
  const rate = asset.fps || fps, step = fps / (rate * clip.speed); // the frames a picture lasts
  const between = offGrid(p.pos * fps) || offGrid((p.pos + p.vis) * fps);
  // Into a picture, or before the first, which then comes ahead of its time.
  const partway = split || startsBetween(win.start, first, rate) || (win.start < first && first <= PICTURE_EDGE);
  // At a steady rate every picture is there, on time. A phone's come early and late, and a screen recorder writes none
  // until the screen changes. A clip that starts in such a pause is short by the rest of it, which nothing here can tell,
  // and a Matroska file of one gives a steady rate. All but an exact file's are held for as long as the clip.
  const saved = asset.previewClock, exact = isSteady(asset) && !!saved && !MILLISECOND_CLOCKED.test(asset.path);
  const whole = Math.ceil(p.vis * fps);
  let missing = 0;
  if (clip.speedKeyframes?.length) {
    // The last picture of a ramp can come two before its end, however long the speed there makes them.
    const end = p.local0 + p.vis;
    if (between || partway) missing = exact ? Math.ceil((end - timelineOffsetForSource(clip, sourceOffsetAt(clip, end) - 2 / rate)) * fps) : whole;
  } else if (clock && clock.origin === undefined) {
    // This clock holds its own last picture.
  } else if (clock || (!split && !clip.reverse && exact && saved?.startPts === 0 && saved.videoStart === 0)) {
    // A steady file's pictures can be counted.
    const picture = (seconds: number) => Math.ceil(Math.max(0, seconds) * rate - 1e-4);
    const start = (p.pos + Math.max(0, -win.start) / clip.speed) * fps;
    const placed = clock ? clock.shift
      : clip.keyframes?.length || clip.mask ? Math.floor(start + 0.001)
      : fillsFrames(clip, asset, fps) ? start : Math.round(start - 0.01);
    // A cut a hair after the next picture, which its time in whole milliseconds can be, may come through or not.
    const pictures = clock ? clock.end - clock.origin : picture(win.end - (hair(0, rate) + 1 / 512) / rate) - picture(win.start);
    missing = Math.ceil((p.pos + p.vis - FRAME_SLACK) * fps) - Math.ceil(placed + pictures * step - 0.001);
  } else if (between || (partway && (!exact || step > 1.01))) {
    // Any other can be one short, and a frame more once it is moved. On whole frames an exact file has a picture for each
    // frame, and one at a faster rate has some to spare.
    missing = exact ? Math.ceil(step - 0.05) + 1 : whole;
  }
  return missing > 0 || needsTrimTail(clip, asset, p, win, fps) ? Math.max(2, missing) : 0;
}

/**
 * Whether a clip could show the picture after its end, back when its length was counted from the first picture it read
 * and not from where the read starts: one played backwards, or from a file whose first picture comes late. Read from
 * one of its pictures' own times it couldn't. A file whose clock was never saved is taken to start at 0, unless a cut
 * falls between two frames. Any other showed it only in a range with no picture of its own (`shownToEnd`), unless its
 * pictures are counted by `clock`.
 */
export function readPastEnd(clip: MediaClip, asset: MediaAsset | undefined, p: Placement, win: SourceWindow, fps: number,
  clock: ReturnType<typeof sectionPictureClock>, split = false): boolean {
  if (!asset || !isMovingAsset(asset) || clock || clip.freezeFrame || clip.speedKeyframes?.length) return false;
  const first = asset.previewClock?.videoStart, rate = asset.fps || fps, pictures = rate * clip.speed / fps; // in one frame
  const between = offGrid(p.pos * fps) || offGrid((p.pos + p.vis) * fps);
  if (first === 0 && !clip.reverse) return split ? between : shownToEnd(clip, asset, p, win, first) !== undefined;
  const uneven = Math.abs(pictures - Math.round(pictures)) * p.vis * fps > 0.01;
  if (!(split && (between || uneven)) && (first !== undefined || !between) && !startsBetween(win.start, first ?? 0, rate)) return false;
  // On whole frames both counts take the same pictures, when each frame is a whole number of them and they keep exact time.
  return between || (first === undefined ? !!clip.reverse : uneven || (!!clip.reverse && MILLISECOND_CLOCKED.test(asset.path)));
}

/**
 * A recording (often Matroska) may have no picture duration. Even a long recording can end a frame early
 * after a fractional seek. Check the actual pictures before accepting a render without the layer below.
 * The final fps filter emits consecutive ticks of the canvas clock. As the pictures pass, mark just
 * the enabled ones whose previous or next tick falls outside the same inclusive window as the overlay.
 * Seeing both ends proves the whole window. It writes two records, and any other number fails the check.
 * A branch of its own for it (`split`, `nullsink`) made FFmpeg 7.1 lose the last picture of a section, or stop.
 */
export function checkCoverEdges(p: Placement, width: number, height: number, file: string, fps: number) {
  const { start, end, enable } = overlayWindow(p);
  const edges = `${enable}*(lt(t-1/${fnum(fps)},${start})+gte(t+1/${fnum(fps)},${end}))`;
  const key = "scarlet.cover";
  return {
    filter: `metadata=add:key=${key}:value=1:enable='${edges}',` +
      `metadata=print:key=${key}:file=${escapeFilterPath(file)}:enable='gte(w,${width})*gte(h,${height})'`,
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
