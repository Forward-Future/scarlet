import { RETURN_FRAMING_SECONDS } from "@scarlet/shared";
import { clipEnd, type MediaAsset, type MediaClip, type Timeline } from "@scarlet/timeline";
import { round2, round3 } from "./analysis.js";
import { BRIEF_PICTURE_SECONDS, briefPictures, isOpaqueAsset, sourceOnScreen, type BriefPicture } from "./brief-pictures.js";
import { boxArea, boxMeet, frameInRegionShown, maskRectAt, pictureBox, type Box } from "./framing.js";

/** A same-framing source-jump cut this soon after returning from full-screen B-roll reads as a flash before a jump. */
export const RETURN_JUMP_CUT_SECONDS = BRIEF_PICTURE_SECONDS;

export type ReturnFramingChange = "framingCut" | "zoomMove" | "jumpCut";

/**
 * Either the opening shot at the start of the video (`opening: true`) or a lower-track picture revealed when a
 * full-screen overlay/B-roll clip (`overlay`) ends that then changes zoom/framing or jump-cuts shortly afterward.
 */
export interface ReturnFraming {
  /** Timeline second where the opening shot begins or the full-screen overlay ends and the picture beneath returns. */
  from: number;
  /** Timeline second where the framing cut, smooth zoom/reframe move, or jump cut begins. */
  to: number;
  /** Seconds the picture held before that change. */
  seconds: number;
  /**
   * `framingCut`: cuts (or snaps via `ease: "hold"` keyframe) to a different zoom, crop, position, or split-screen mask.
   * `zoomMove`: starts (or is mid-way through) a smooth keyframed zoom or reframe right away.
   * `jumpCut`: a same-framing source-jump cut plays right after returning from an overlay (under 1 s).
   */
  change: ReturnFramingChange;
  /** The full-screen overlay clip that ended (omitted when `opening` is true). */
  overlay?: string;
  /** True when the framing shifts right at the start of the video rather than after an overlay. */
  opening?: true;
  /** The opening or returning clip, and its recording. */
  shows: string;
  mediaId: string;
  /** Next clip on the same track when the change lands on a clip cut. */
  afterClip?: string;
  /** Effective zoom before and after (`1` = full frame width), when framing changes. */
  fromZoom?: number;
  toZoom?: number;
  /** Timeline second where a smooth `zoomMove` finishes. */
  moveTo?: number;
}

export interface ReturnFramingOptions {
  /** Seconds at the start of the video or after a full-screen overlay ends to look for a framing/zoom change. Defaults to `RETURN_FRAMING_SECONDS` (3 s); `0` disables. */
  windowSeconds?: number;
  /** Seconds after a full-screen overlay ends to look for a same-framing source-jump cut. Defaults to `RETURN_JUMP_CUT_SECONDS` (1 s). */
  jumpCutSeconds?: number;
  /** Brief pictures already reported on the same timeline so `< 1 s` hard framing cuts aren't reported twice. */
  existingBrief?: readonly BriefPicture[];
}

interface Layer {
  clip: MediaClip;
  order: number;
  source: { width: number; height: number };
}

interface FramingState {
  zoom: number;
  frame: Box;
  region: Box;
}

const WHOLE: Box = [0, 0, 1, 1];
/** Relative zoom change (4%) or framing/region edge shift (3%) required to count as a noticeable framing change. */
const ZOOM_CHANGE = 0.04;
const BOX_CHANGE = 0.03;
/** Minimum visible canvas share for a revealed lower-track clip (skips small corner PiP insets). */
const MIN_REVEALED_SHARE = 0.25;
/** Sub-half-frame rounding tolerance (at 30 fps) below which a clip boundary isn't treated as a separate visible jump cut. */
const SEAM_SLACK = 0.017;

function visibleCanvasBox(clip: MediaClip, local: number, source: { width: number; height: number }, canvas: { width: number; height: number }): Box | null {
  if (clip.transform?.rotation) return null;
  const box = boxMeet(pictureBox(clip, local, source, canvas), WHOLE);
  if (box[2] <= box[0] || box[3] <= box[1]) return null;
  if (!clip.mask && !(clip.keyframes ?? []).some(k => k.mask !== undefined)) return box;
  const rect = maskRectAt(clip, local);
  if (!rect) return null;
  const masked = boxMeet(box, rect);
  return masked[2] > masked[0] && masked[3] > masked[1] ? masked : null;
}

function fillsCanvas(clip: MediaClip, local: number, source: { width: number; height: number }, canvas: { width: number; height: number }): boolean {
  if (clip.opacity < 1) return false;
  const box = visibleCanvasBox(clip, local, source, canvas);
  return !!box && box[0] <= 0.004 && box[1] <= 0.004 && box[2] >= 0.996 && box[3] >= 0.996;
}

function framingStateAt(clip: MediaClip, local: number, source: { width: number; height: number }, canvas: { width: number; height: number }): FramingState | null {
  const clamped = Math.max(0, Math.min(local, Math.max(0, clipEnd(clip) - clip.timelineIn - 1e-4)));
  const inRegion = frameInRegionShown(clip, clamped, source, canvas);
  if (inRegion) {
    const fw = Math.max(1e-4, inRegion.frame[2] - inRegion.frame[0]);
    const rw = Math.max(1e-4, inRegion.region[2] - inRegion.region[0]);
    return { zoom: rw / fw, frame: inRegion.frame, region: inRegion.region };
  }
  const frame = sourceOnScreen(clip, clamped, source, canvas);
  const region = visibleCanvasBox(clip, clamped, source, canvas);
  if (!frame || !region) return null;
  const fw = Math.max(1e-4, frame[2] - frame[0]);
  const rw = Math.max(1e-4, region[2] - region[0]);
  return { zoom: rw / fw, frame, region };
}

function framingChanged(a: FramingState | null, b: FramingState | null): boolean {
  if (!a || !b) return false;
  if (Math.abs(b.zoom / a.zoom - 1) >= ZOOM_CHANGE) return true;
  if (a.frame.some((v, i) => Math.abs(v - b.frame[i]!) >= BOX_CHANGE)) return true;
  if (a.region.some((v, i) => Math.abs(v - b.region[i]!) >= BOX_CHANGE)) return true;
  return false;
}

/**
 * Where a full-screen overlay or B-roll clip ends back onto a lower-track picture (such as the camera) and that
 * picture changes zoom/framing within `windowSeconds` (default 3 s), starts a smooth zoom/reframe right away, or hits
 * a same-framing source-jump cut within `jumpCutSeconds` (default 1 s).
 *
 * Adding B-roll on top of an already-punched-in timeline, or smoothing camera moves into a split-screen right after a
 * full-screen card, left 2–3 s wide shots before a punch-in, immediate wide-to-split glides, and 2-frame jump cuts right
 * after B-roll exits (2026-12-03). This reports what it measures as evidence; how to frame the return is the model's
 * and skill's call.
 */
export function returnFramings(
  timeline: Timeline,
  media: readonly MediaAsset[],
  canvas: { width: number; height: number },
  opts: ReturnFramingOptions = {},
): ReturnFraming[] {
  const windowSeconds = opts.windowSeconds ?? RETURN_FRAMING_SECONDS;
  if (windowSeconds <= 0) return [];
  const jumpCutSeconds = Math.min(opts.jumpCutSeconds ?? RETURN_JUMP_CUT_SECONDS, windowSeconds);
  const existingBrief = opts.existingBrief ?? [];

  const assets = new Map(media.map(m => [m.id, m]));
  const layers: Layer[] = timeline.tracks.flatMap((track, order) => track.kind !== "video" || track.hidden ? [] :
    track.clips.flatMap(clip => {
      if (clip.kind !== "media" || clip.enabled === false || clip.opacity <= 0) return [];
      const asset = assets.get(clip.mediaId);
      if (!isOpaqueAsset(asset)) return [];
      return [{ clip, order, source: { width: asset.width || canvas.width, height: asset.height || canvas.height } }];
    }));
  if (!layers.length) return [];

  const lowestOrder = Math.min(...layers.map(l => l.order));
  const start = Math.min(...layers.map(l => l.clip.timelineIn));
  const end = Math.max(0, ...layers.map(l => clipEnd(l.clip)));
  const byTrack = new Map<number, Layer[]>();
  for (const l of layers) byTrack.set(l.order, [...byTrack.get(l.order) ?? [], l]);
  for (const list of byTrack.values()) list.sort((a, b) => a.clip.timelineIn - b.clip.timelineIn);

  const layersDesc = [...layers].sort((a, b) => b.order - a.order || a.clip.timelineIn - b.clip.timelineIn);
  const fullScreenCovering = (t: number, minOrder: number, excludeClipId?: string) =>
    layersDesc.find(l => l.order >= minOrder && l.clip.id !== excludeClipId &&
      l.clip.timelineIn <= t + 1e-6 && t < clipEnd(l.clip) - 1e-6 &&
      fillsCanvas(l.clip, t - l.clip.timelineIn, l.source, canvas));

  const nextFullCoverAfter = (t: number, minOrder: number, maxTime: number): number => {
    let earliest = maxTime;
    for (const l of layersDesc) {
      if (l.order < minOrder) continue;
      const s = l.clip.timelineIn, e = clipEnd(l.clip);
      if (e <= t + 1e-4 || s >= earliest) continue;
      const probe = Math.max(s + 1e-3, t + 0.005);
      if (probe < e && fillsCanvas(l.clip, probe - s, l.source, canvas)) {
        earliest = Math.min(earliest, Math.max(t, s));
      }
    }
    return earliest;
  };

  const coveredByBrief = (from: number, to: number) =>
    existingBrief.some(b => Math.abs(b.from - from) <= 0.02 && b.to >= to - 0.02);

  const found: ReturnFraming[] = [];
  const seenExits = new Set<string>();

  const scanRevealed = (tEnd: number, revealed: Layer, origin: { overlay: string } | { opening: true }) => {
    const exitKey = `${revealed.order}@${Math.round(tEnd * 1000)}`;
    if (seenExits.has(exitKey)) return;
    seenExits.add(exitKey);

    // Walk forward along the revealed recording on its track until `limit` (window end, next full-screen cover, or media change).
    const limit = nextFullCoverAfter(tEnd, revealed.order + 1, Math.min(end, tEnd + windowSeconds));
    if (limit <= tEnd + 1e-3) return;

    const trackClips = byTrack.get(revealed.order) ?? [];
    const startIdx = trackClips.findIndex(l => l.clip.id === revealed.clip.id);
    if (startIdx < 0) return;

    const run: Layer[] = [revealed];
    for (let i = startIdx + 1; i < trackClips.length; i++) {
      const prev = run.at(-1)!, curr = trackClips[i]!;
      if (curr.clip.timelineIn >= limit - 1e-4) break;
      if (curr.clip.mediaId !== revealed.clip.mediaId || curr.clip.timelineIn - clipEnd(prev.clip) > 0.05) break;
      run.push(curr);
    }

    type Candidate = ReturnFraming;
    let earliest: Candidate | undefined;
    const consider = (c: Candidate) => {
      if (!earliest || c.to < earliest.to - 1e-4 || (Math.abs(c.to - earliest.to) <= 1e-4 && c.change !== "jumpCut" && earliest.change === "jumpCut")) {
        earliest = c;
      }
    };

    // 1. Check clip-to-clip cuts inside the run (framing cut within `windowSeconds`, or same-framing source jump within `jumpCutSeconds` after an overlay).
    for (let i = 1; i < run.length; i++) {
      const prev = run[i - 1]!, curr = run[i]!;
      const cutAt = curr.clip.timelineIn;
      const dt = cutAt - tEnd;
      if (dt <= SEAM_SLACK || cutAt >= limit - 1e-4) continue;
      const beforeState = framingStateAt(prev.clip, clipEnd(prev.clip) - prev.clip.timelineIn - 1e-3, prev.source, canvas);
      const afterState = framingStateAt(curr.clip, 0, curr.source, canvas);
      if (framingChanged(beforeState, afterState)) {
        if (dt <= windowSeconds + 1e-4 && !coveredByBrief(tEnd, cutAt)) {
          consider({
            from: round3(tEnd), to: round3(cutAt), seconds: round3(dt),
            change: "framingCut", ...origin, shows: prev.clip.id,
            mediaId: revealed.clip.mediaId, afterClip: curr.clip.id,
            fromZoom: round2(beforeState!.zoom), toZoom: round2(afterState!.zoom),
          });
        }
      } else if (!("opening" in origin) && dt < jumpCutSeconds - 1e-4 && Math.abs(curr.clip.sourceIn - prev.clip.sourceOut) > 0.05) {
        consider({
          from: round3(tEnd), to: round3(cutAt), seconds: round3(dt),
          change: "jumpCut", ...origin, shows: prev.clip.id,
          mediaId: revealed.clip.mediaId, afterClip: curr.clip.id,
        });
      }
    }

    // 2. Check keyframes inside each clip of the run (smooth zoom/reframe moves and instantaneous hold steps).
    for (const layer of run) {
      const kfs = [...(layer.clip.keyframes ?? [])].sort((a, b) => a.time - b.time);
      if (kfs.length < 2) continue;
      const cStart = layer.clip.timelineIn, cEnd = clipEnd(layer.clip);
      const times = [...new Set(kfs.map(k => k.time))];
      for (let i = 0; i < times.length - 1; i++) {
        const localA = times[i]!, localB = times[i + 1]!;
        const atA = cStart + localA, atB = cStart + localB;
        const holdAll = kfs.filter(k => Math.abs(k.time - localA) < 1e-6).every(k => (k.ease ?? "linear") === "hold");
        if (holdAll) {
          // Instantaneous hold step at `atB`.
          const dt = atB - tEnd;
          if (dt <= SEAM_SLACK || atB >= limit - 1e-4 || atB <= cStart + 1e-4 || atB >= cEnd - 1e-4) continue;
          const beforeState = framingStateAt(layer.clip, Math.max(0, localB - 1e-3), layer.source, canvas);
          const afterState = framingStateAt(layer.clip, Math.min(cEnd - cStart, localB + 1e-3), layer.source, canvas);
          if (framingChanged(beforeState, afterState) && dt <= windowSeconds + 1e-4 && !coveredByBrief(tEnd, atB)) {
            consider({
              from: round3(tEnd), to: round3(atB), seconds: round3(dt),
              change: "framingCut", ...origin, shows: layer.clip.id,
              mediaId: revealed.clip.mediaId,
              fromZoom: round2(beforeState!.zoom), toZoom: round2(afterState!.zoom),
            });
          }
          continue;
        }
        // Smooth keyframed move from `atA` to `atB`.
        if (atB <= Math.max(tEnd, cStart) + 0.04) continue;
        if (atA >= limit - 1e-4) break;
        const visStart = Math.max(tEnd, cStart, atA);
        const visEnd = Math.min(limit, cEnd, atB);
        if (visEnd <= visStart + 0.02) continue;
        const startState = framingStateAt(layer.clip, visStart - cStart, layer.source, canvas);
        const endState = framingStateAt(layer.clip, visEnd - cStart, layer.source, canvas);
        if (!framingChanged(startState, endState)) continue;
        const dt = Math.max(0, visStart - tEnd);
        if (dt <= windowSeconds + 1e-4) {
          consider({
            from: round3(tEnd), to: round3(visStart), seconds: round3(dt),
            change: "zoomMove", ...origin, shows: layer.clip.id,
            mediaId: revealed.clip.mediaId,
            fromZoom: round2(startState!.zoom), toZoom: round2(endState!.zoom),
            moveTo: round3(Math.min(cEnd, atB)),
          });
        }
      }
    }

    if (earliest) found.push(earliest);
  };

  // Opening of the video (t = 0): shifting framing/zoom right after the video begins reads the same as shifting right after B-roll returns.
  if (start <= 1e-3 && end > 0.02) {
    const tOpen = start + 0.002;
    const openingClip = layersDesc.find(l => {
      if (!(l.clip.timelineIn <= tOpen + 0.02 && tOpen < clipEnd(l.clip) - 1e-6)) return false;
      const box = visibleCanvasBox(l.clip, Math.max(0, tOpen - l.clip.timelineIn), l.source, canvas);
      return !!box && boxArea(box) >= MIN_REVEALED_SHARE;
    });
    if (openingClip) scanRevealed(start, openingClip, { opening: true });
  }

  for (const overlay of layersDesc) {
    if (overlay.order <= lowestOrder) continue;
    const tEnd = clipEnd(overlay.clip);
    if (tEnd <= 0 || tEnd >= end - 0.02) continue;

    // Confirm this overlay was actually the visible full-screen picture just before it ended.
    const tBefore = Math.max(overlay.clip.timelineIn, tEnd - Math.min(0.01, (tEnd - overlay.clip.timelineIn) / 2));
    if (!fillsCanvas(overlay.clip, tBefore - overlay.clip.timelineIn, overlay.source, canvas)) continue;
    if (fullScreenCovering(tBefore, overlay.order + 1)) continue;

    // Skip if another full-screen overlay on the same or a higher track immediately takes over (no return beneath).
    if (fullScreenCovering(tEnd + 0.002, overlay.order, overlay.clip.id) ||
        fullScreenCovering(tEnd + 0.04, overlay.order, overlay.clip.id)) continue;

    // Find the topmost lower-track opaque clip revealed right after `tEnd` covering a meaningful share of the canvas.
    const tAfter = tEnd + 0.002;
    const revealed = layersDesc.find(l => {
      if (l.order >= overlay.order) return false;
      if (!(l.clip.timelineIn <= tAfter + 0.02 && tAfter < clipEnd(l.clip) - 1e-6)) return false;
      const box = visibleCanvasBox(l.clip, Math.max(0, tAfter - l.clip.timelineIn), l.source, canvas);
      return !!box && boxArea(box) >= MIN_REVEALED_SHARE;
    });
    if (!revealed) continue;

    scanRevealed(tEnd, revealed, { overlay: overlay.clip.id });
  }

  return found.sort((a, b) => a.from - b.from || a.to - b.to);
}

/**
 * Only the return-framing issues this edit introduced or changed: pre-existing ones elsewhere on the timeline (anchored
 * on the returning clip's source clock so earlier ripple shifts don't re-report them) stay out of this save's report.
 */
export function newReturnFramings(
  before: Timeline | null,
  after: Timeline,
  media: readonly MediaAsset[],
  canvas: { width: number; height: number },
  opts: ReturnFramingOptions = {},
): ReturnFraming[] {
  const sigOf = (tl: Timeline, item: ReturnFraming) => {
    const clips = new Map(tl.tracks.flatMap(t => t.clips.filter((c): c is MediaClip => c.kind === "media").map(c => [c.id, c] as const)));
    const ov = item.overlay ? clips.get(item.overlay) : undefined;
    const sh = clips.get(item.shows);
    const src = sh && item.from >= sh.timelineIn - 0.05 && item.from <= clipEnd(sh) + 0.05
      ? (sh.sourceIn + Math.max(0, item.from - sh.timelineIn) * (sh.speed ?? 1)).toFixed(1)
      : item.from.toFixed(1);
    const originKey = item.opening ? "opening" : (ov?.mediaId ?? item.overlay ?? "");
    return `${item.change}|${originKey}|${item.mediaId}@${src}|${item.seconds.toFixed(1)}|${item.fromZoom ?? ""}>${item.toZoom ?? ""}`;
  };
  const beforeOpts: ReturnFramingOptions = {
    windowSeconds: opts.windowSeconds,
    jumpCutSeconds: opts.jumpCutSeconds,
    existingBrief: before ? briefPictures(before, media, canvas) : [],
  };
  const afterOpts: ReturnFramingOptions = {
    windowSeconds: opts.windowSeconds,
    jumpCutSeconds: opts.jumpCutSeconds,
    existingBrief: opts.existingBrief ?? briefPictures(after, media, canvas),
  };
  const had = new Set(before ? returnFramings(before, media, canvas, beforeOpts).map(r => sigOf(before, r)) : []);
  return returnFramings(after, media, canvas, afterOpts).filter(r => !had.has(sigOf(after, r)));
}

export const RETURN_FRAMING_NEXT =
  `Each item in returnFraming has either the opening shot (\`opening: true\`) or a full-screen overlay (\`overlay\`) ending at \`from\` onto \`shows\`, which then changes framing (\`framingCut\` or smooth \`zoomMove\`) or hits a jump cut (\`jumpCut\`) \`seconds\` later at \`to\`. ` +
  "To avoid a jarring shift right at the start of the video or right after returning from full-screen B-roll, land already in the target framing when the video opens or the overlay ends (including when opening or returning straight into a split-screen or side-shift instead of starting wide and cutting or zooming in right away), hold the framing steady through the next beat, or extend the overlay onto the cut — or leave it if the move is intentional.";
