import { CAMERA_MOTION_GAP_SECONDS } from "@scarlet/shared";
import { clipEnd, sameJson, type MediaAsset, type MediaClip, type Timeline } from "@scarlet/timeline";
import { round2, round3 } from "./analysis.js";
import { BRIEF_PICTURE_SECONDS, isOpaqueAsset, sourceOnScreen } from "./brief-pictures.js";
import { boxArea, boxMeet, frameInRegionShown, maskRectAt, pictureBox, type Box } from "./framing.js";

export type CameraMotionKind = "doubleMove" | "snapMove" | "quickReversal" | "shortHold";

/**
 * A broken or jarring camera/framing move sequence on a visible recording:
 * - `doubleMove`: a smooth zoom/pan repeats in the same direction right after another — either after snapping back at
 *   a clip seam (such as an orphaned zoom-out left behind when a graphic was shifted earlier) or after a brief pause.
 * - `snapMove`: a visible smooth move starts immediately after or ends immediately before an abrupt framing snap on
 *   the same recording (such as a leftover zoom-out or zoom-in at a shifted edge).
 * - `quickReversal`: the framing zooms out and quickly zooms back in (within `gapSeconds`, default 2 s) or zooms in
 *   and immediately pulls back out (under 1 s) with only a brief steady hold between moves.
 * - `shortHold`: any other framing held for less than `holdUnder` between two changes of it, listed only when the
 *   check is asked for it, since how long a framing should hold is the skill's to say.
 */
export interface CameraMotionIssue {
  issue: CameraMotionKind;
  /** Timeline seconds spanning the issue. */
  from: number;
  to: number;
  mediaId: string;
  /** Clip carrying the first move or incoming edge. */
  clip: string;
  /** Clip carrying the second move or outgoing edge, when on a different clip. */
  nextClip?: string;
  /** Timeline second of the abrupt framing snap, for `snapMove` and snapped `doubleMove`. */
  snapAt?: number;
  /** Steady hold seconds between the two moves, for `quickReversal`, `shortHold` and paused `doubleMove`. */
  gap?: number;
  /** Effective zoom (`1` = full frame width) at the start and end of the first move or snap. */
  fromZoom: number;
  toZoom: number;
  /** Effective zoom at the start and end of the second move (or after a trailing snap). */
  nextFromZoom?: number;
  nextToZoom?: number;
}

export interface CameraMotionOptions {
  /** Max steady hold (seconds) between zooming out and zooming right back in. Defaults to `CAMERA_MOTION_GAP_SECONDS` (2 s). */
  gapSeconds?: number;
  /** The shortest a framing may hold between two changes of it, in seconds. Omitted, `shortHold` isn't looked for. */
  holdUnder?: number;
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

type MoveDir = "in" | "out" | "pan";

interface MoveEvent {
  kind: "move";
  from: number;
  to: number;
  fromState: FramingState;
  toState: FramingState;
  startClipId: string;
  endClipId: string;
}

interface CutEvent {
  kind: "cut";
  from: number;
  to: number;
  fromState: FramingState;
  toState: FramingState;
  startClipId: string;
  endClipId: string;
  seamless: boolean;
}

type FramingEvent = MoveEvent | CutEvent;

const WHOLE: Box = [0, 0, 1, 1];
/** Relative zoom change (4%) or framing/region edge shift (3%) required to count as a noticeable framing change. */
const ZOOM_CHANGE = 0.04;
const BOX_CHANGE = 0.03;
/** Minimum visible canvas share so small corner PiP insets aren't checked as main camera/screen framing. */
const MIN_VISIBLE_SHARE = 0.25;
/** Sub-half-frame rounding tolerance (at 30 fps) for abutting clip boundaries. */
const SEAM_SLACK = 0.017;
/** Distance from a clip seam or hold step within which a framing snap counts as directly touching a smooth move. */
const SNAP_MARGIN = 0.15;
/** Max gap between a smooth move and a snapped repeat of that same move to combine them as `doubleMove`. */
const REPEAT_SNAP_GAP = 1.5;
/** Max pause between two smooth moves in the same direction (without a snap) or a fleeting zoom-in before zoom-out. */
const STUTTER_GAP = BRIEF_PICTURE_SECONDS;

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
  const dur = Math.max(0, clipEnd(clip) - clip.timelineIn);
  const clamped = Math.max(0, Math.min(local, dur));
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

function framingMovedSlightly(a: FramingState | null, b: FramingState | null): boolean {
  if (!a || !b) return false;
  if (Math.abs(b.zoom / a.zoom - 1) >= 0.002) return true;
  if (a.frame.some((v, i) => Math.abs(v - b.frame[i]!) >= 0.002)) return true;
  if (a.region.some((v, i) => Math.abs(v - b.region[i]!) >= 0.002)) return true;
  return false;
}

function stateDist(a: FramingState, b: FramingState): number {
  let d = Math.abs(b.zoom - a.zoom) / Math.max(a.zoom, b.zoom, 1e-4);
  for (let i = 0; i < 4; i++) {
    d = Math.max(d, Math.abs(a.frame[i]! - b.frame[i]!), Math.abs(a.region[i]! - b.region[i]!));
  }
  return d;
}

function zoomDir(a: FramingState, b: FramingState): MoveDir {
  const rel = (b.zoom - a.zoom) / Math.max(a.zoom, b.zoom, 1e-4);
  if (rel >= ZOOM_CHANGE) return "in";
  if (rel <= -ZOOM_CHANGE) return "out";
  return "pan";
}

function panVec(a: FramingState, b: FramingState): [number, number] {
  return [
    ((b.frame[0] + b.frame[2]) - (a.frame[0] + a.frame[2])) / 2,
    ((b.frame[1] + b.frame[3]) - (a.frame[1] + a.frame[3])) / 2,
  ];
}

function movesContinueSameWay(a: MoveEvent, b: MoveEvent): boolean {
  const dzA = a.toState.zoom - a.fromState.zoom;
  const dzB = b.toState.zoom - b.fromState.zoom;
  // Reversing zoom direction at a join is two distinct moves, never one continuous glide.
  if (dzA * dzB < -1e-4) return false;
  const [dxA, dyA] = panVec(a.fromState, a.toState);
  const [dxB, dyB] = panVec(b.fromState, b.toState);
  const dot = dzA * dzB + dxA * dxB + dyA * dyB;
  return dot >= -1e-5;
}

function sameDirection(a: FramingEvent, b: FramingEvent): boolean {
  const dA = zoomDir(a.fromState, a.toState);
  const dB = zoomDir(b.fromState, b.toState);
  if (dA !== "pan" || dB !== "pan") return dA === dB;
  const [dxA, dyA] = panVec(a.fromState, a.toState);
  const [dxB, dyB] = panVec(b.fromState, b.toState);
  return dxA * dxB + dyA * dyB > 1e-4;
}

function opposesMove(first: FramingEvent, second: FramingEvent): boolean {
  const dA = zoomDir(first.fromState, first.toState);
  const dB = zoomDir(second.fromState, second.toState);
  if ((dA === "in" && dB === "out") || (dA === "out" && dB === "in")) return true;
  // Pure pan or combined shift that returns significantly toward where the first event started.
  const jump = stateDist(first.fromState, first.toState);
  if (jump > 0 && stateDist(second.toState, first.fromState) < jump * 0.65) return true;
  const [dxA, dyA] = panVec(first.fromState, first.toState);
  const [dxB, dyB] = panVec(second.fromState, second.toState);
  return dA === "pan" && dB === "pan" && dxA * dxB + dyA * dyB < -1e-4;
}

/**
 * Scan visible video tracks for double zooms, abrupt framing snaps directly into or out of smooth moves, and quick
 * zoom-out-then-zoom-in (or fleeting zoom-in-then-zoom-out) reversals.
 *
 * Moving or shortening a framed graphic left orphaned zoom-out keyframes on the clip right after the new end (causing
 * a snap-back and double zoom-out at 0:26), and a separate emphasis-zoom pass zoomed back out 0.65 s before the next
 * graphic's zoom-in (at 0:36 and 11:48) (2026-12-06). This measures those camera-motion seams as evidence; how to
 * resolve them is the model's and skill's call.
 */
export function cameraMotions(
  timeline: Timeline,
  media: readonly MediaAsset[],
  canvas: { width: number; height: number },
  opts: CameraMotionOptions = {},
): CameraMotionIssue[] {
  const gapSeconds = opts.gapSeconds ?? CAMERA_MOTION_GAP_SECONDS, holdUnder = opts.holdUnder ?? 0;
  const assets = new Map(media.map(m => [m.id, m]));
  const layers: Layer[] = timeline.tracks.flatMap((track, order) => track.kind !== "video" || track.hidden ? [] :
    track.clips.flatMap(clip => {
      if (clip.kind !== "media" || clip.enabled === false || clip.opacity <= 0) return [];
      const asset = assets.get(clip.mediaId);
      if (!isOpaqueAsset(asset)) return [];
      return [{ clip, order, source: { width: asset.width || canvas.width, height: asset.height || canvas.height } }];
    }));
  if (!layers.length) return [];

  const byTrack = new Map<number, Layer[]>();
  for (const layer of layers) {
    const track = byTrack.get(layer.order);
    if (track) track.push(layer);
    else byTrack.set(layer.order, [layer]);
  }
  for (const list of byTrack.values()) list.sort((a, b) => a.clip.timelineIn - b.clip.timelineIn);

  const layersDesc = [...layers].sort((a, b) => b.order - a.order || a.clip.timelineIn - b.clip.timelineIn);
  // All three coverage checks stop at this track. Only tracks above it can hide its picture.
  const coveredAt = (order: number, t: number) => {
    for (const l of layersDesc) {
      if (l.order <= order) break;
      if (l.clip.timelineIn <= t + 1e-6 && t < clipEnd(l.clip) - 1e-6 &&
        fillsCanvas(l.clip, t - l.clip.timelineIn, l.source, canvas)) return true;
    }
    return false;
  };

  const coveredAtSeam = (order: number, t: number) =>
    coveredAt(order, Math.max(0, t - 0.005)) && coveredAt(order, t + 0.005);

  const coveredThroughout = (order: number, from: number, to: number) => {
    if (to <= from) return coveredAt(order, from);
    const probes = [from + Math.min(0.01, (to - from) / 4), (from + to) / 2, to - Math.min(0.01, (to - from) / 4)];
    for (const l of layersDesc) {
      if (l.order <= order) break;
      const s = l.clip.timelineIn, e = clipEnd(l.clip);
      if (s > from + 0.01 && s < to - 0.01) probes.push(s - 0.005, s + 0.005);
      if (e > from + 0.01 && e < to - 0.01) probes.push(e - 0.005, e + 0.005);
    }
    return probes.every(t => coveredAt(order, t));
  };

  /** True when an opaque full-frame upper layer takes over between `from` and `to` (making it a cutaway, handled by returnFraming). */
  const opaqueCutawayBetween = (order: number, from: number, to: number) => {
    if (to <= from + 0.02) return false;
    for (const l of layersDesc) {
      if (l.order <= order) break;
      const s = Math.max(from, l.clip.timelineIn), e = Math.min(to, clipEnd(l.clip));
      if (e - s < 0.05) continue;
      const mid = (s + e) / 2;
      if (fillsCanvas(l.clip, mid - l.clip.timelineIn, l.source, canvas)) return true;
    }
    return false;
  };

  const isMainSized = (layer: Layer) => {
    const dur = Math.max(0, clipEnd(layer.clip) - layer.clip.timelineIn);
    const mid = visibleCanvasBox(layer.clip, dur / 2, layer.source, canvas);
    return !!mid && boxArea(mid) >= MIN_VISIBLE_SHARE;
  };

  const found: CameraMotionIssue[] = [];

  for (const [trackOrder, trackLayers] of byTrack) {
    // Partition this track into contiguous same-recording runs of main-sized clips.
    const runs: Layer[][] = [];
    for (const layer of trackLayers) {
      if (!isMainSized(layer)) continue;
      const cur = runs.at(-1);
      const prev = cur?.at(-1);
      if (prev && prev.clip.mediaId === layer.clip.mediaId && Math.abs(layer.clip.timelineIn - clipEnd(prev.clip)) <= SEAM_SLACK) {
        cur!.push(layer);
      } else {
        runs.push([layer]);
      }
    }

    for (const run of runs) {
      const mediaId = run[0]!.clip.mediaId;
      const rawMoves: MoveEvent[] = [];
      const cuts: CutEvent[] = [];

      for (let i = 0; i < run.length; i++) {
        const layer = run[i]!;
        const c = layer.clip;
        const cStart = c.timelineIn, cEnd = clipEnd(c);

        // Clip-seam framing cut between consecutive clips of the same recording.
        if (i > 0) {
          const prev = run[i - 1]!;
          const seam = cStart;
          if (!coveredAtSeam(trackOrder, seam)) {
            const prevState = framingStateAt(prev.clip, Math.max(0, clipEnd(prev.clip) - prev.clip.timelineIn - 1e-4), prev.source, canvas);
            const nextState = framingStateAt(c, 0, layer.source, canvas);
            if (prevState && nextState && framingChanged(prevState, nextState)) {
              const seamless = Math.abs(c.sourceIn - prev.clip.sourceOut) <= 0.05 &&
                (c.speed ?? 1) === (prev.clip.speed ?? 1) && !c.reverse && !prev.clip.reverse;
              cuts.push({
                kind: "cut", from: seam, to: seam, fromState: prevState, toState: nextState,
                startClipId: prev.clip.id, endClipId: c.id, seamless,
              });
            }
          }
        }

        const kfs = (c.keyframes ?? []).filter(k =>
          k.mask !== undefined || Object.keys(k.transform ?? {}).length > 0,
        ).sort((a, b) => a.time - b.time);
        if (kfs.length < 2) continue;

        const times = [...new Set(kfs.map(k => k.time))];
        for (let k = 0; k < times.length - 1; k++) {
          const localA = times[k]!, localB = times[k + 1]!;
          const atA = cStart + localA, atB = cStart + localB;
          const holdAll = kfs.filter(f => Math.abs(f.time - localA) < 1e-6).every(f => (f.ease ?? "linear") === "hold");
          if (holdAll) {
            if (atB <= cStart + 1e-4 || atB >= cEnd - 1e-4 || coveredAtSeam(trackOrder, atB)) continue;
            const beforeState = framingStateAt(c, Math.max(0, localB - 1e-3), layer.source, canvas);
            const afterState = framingStateAt(c, Math.min(cEnd - cStart, localB + 1e-3), layer.source, canvas);
            if (beforeState && afterState && framingChanged(beforeState, afterState)) {
              cuts.push({
                kind: "cut", from: atB, to: atB, fromState: beforeState, toState: afterState,
                startClipId: c.id, endClipId: c.id, seamless: true,
              });
            }
            continue;
          }
          const visStart = Math.max(cStart, atA), visEnd = Math.min(cEnd, atB);
          if (visEnd <= visStart + 0.02) continue;
          if (coveredThroughout(trackOrder, visStart, visEnd)) continue;
          const startState = framingStateAt(c, visStart - cStart, layer.source, canvas);
          const endState = framingStateAt(c, visEnd - cStart, layer.source, canvas);
          if (!startState || !endState || !framingMovedSlightly(startState, endState)) continue;
          rawMoves.push({
            kind: "move", from: visStart, to: visEnd, fromState: startState, toState: endState,
            startClipId: c.id, endClipId: c.id,
          });
        }
      }

      // Merge smooth move pieces that continue seamlessly across clip cuts into whole logical moves.
      const mergedMoves: MoveEvent[] = [];
      for (const m of rawMoves.sort((a, b) => a.from - b.from || a.to - b.to)) {
        const prev = mergedMoves.at(-1);
        const continuous = !!prev && Math.abs(m.from - prev.to) <= SEAM_SLACK &&
          !framingChanged(prev.toState, m.fromState) &&
          !cuts.some(c => c.from >= prev.to - SEAM_SLACK && c.from <= m.from + SEAM_SLACK) &&
          movesContinueSameWay(prev, m);
        if (continuous) {
          prev!.to = m.to;
          prev!.toState = m.toState;
          prev!.endClipId = m.endClipId;
        } else {
          mergedMoves.push({ ...m });
        }
      }

      const significantMoves = mergedMoves.filter(m => framingChanged(m.fromState, m.toState));
      if (!significantMoves.length && !(holdUnder && cuts.length > 1)) continue;

      const events: FramingEvent[] = [...significantMoves, ...cuts].sort((a, b) =>
        a.from - b.from || (a.kind === "cut" ? -1 : 1) - (b.kind === "cut" ? -1 : 1),
      );
      const consumedCuts = new Set<number>();

      // Pass 1: Framing snaps directly into or out of smooth moves, including snapped double moves (e.g. double zoom-out).
      for (let i = 0; i < events.length; i++) {
        const ev = events[i]!;
        if (ev.kind !== "cut" || consumedCuts.has(i)) continue;
        const prev = i > 0 ? events[i - 1] : undefined;
        const next = i + 1 < events.length ? events[i + 1] : undefined;

        const nextTouches = !!next && next.kind === "move" &&
          next.from - ev.to >= -1e-4 && next.from - ev.to <= SNAP_MARGIN &&
          !opaqueCutawayBetween(trackOrder, ev.to, next.from);
        const prevTouches = !!prev && prev.kind === "move" &&
          ev.from - prev.to >= -1e-4 && ev.from - prev.to <= SNAP_MARGIN &&
          !opaqueCutawayBetween(trackOrder, prev.to, ev.from);

        // Snap immediately before a smooth move: check whether it repeats a move that just finished (double zoom).
        if (nextTouches) {
          const prevMove = prev?.kind === "move" &&
            ev.from - prev.to >= -1e-4 && ev.from - prev.to <= REPEAT_SNAP_GAP &&
            !opaqueCutawayBetween(trackOrder, prev.to, ev.from)
            ? prev : undefined;
          if (prevMove && sameDirection(prevMove, next)) {
            consumedCuts.add(i);
            found.push({
              issue: "doubleMove",
              from: round3(prevMove.from),
              to: round3(next.to),
              mediaId,
              clip: prevMove.endClipId,
              ...(next.startClipId !== prevMove.endClipId && { nextClip: next.startClipId }),
              snapAt: round3(ev.from),
              fromZoom: round2(prevMove.fromState.zoom),
              toZoom: round2(prevMove.toState.zoom),
              nextFromZoom: round2(next.fromState.zoom),
              nextToZoom: round2(next.toState.zoom),
            });
            continue;
          }
          if (ev.seamless || opposesMove(ev, next)) {
            consumedCuts.add(i);
            found.push({
              issue: "snapMove",
              from: round3(ev.from),
              to: round3(next.to),
              mediaId,
              clip: ev.startClipId,
              ...(next.startClipId !== ev.startClipId && { nextClip: next.startClipId }),
              snapAt: round3(ev.from),
              fromZoom: round2(ev.fromState.zoom),
              toZoom: round2(ev.toState.zoom),
              nextFromZoom: round2(next.fromState.zoom),
              nextToZoom: round2(next.toState.zoom),
            });
            continue;
          }
        }

        // Snap immediately after a smooth move (e.g. orphaned zoom-in that hard-cuts straight back to wide).
        if (prevTouches && (ev.seamless || opposesMove(prev, ev))) {
          consumedCuts.add(i);
          found.push({
            issue: "snapMove",
            from: round3(prev.from),
            to: round3(ev.to),
            mediaId,
            clip: prev.endClipId,
            ...(ev.endClipId !== prev.endClipId && { nextClip: ev.endClipId }),
            snapAt: round3(ev.from),
            fromZoom: round2(prev.fromState.zoom),
            toZoom: round2(prev.toState.zoom),
            nextFromZoom: round2(ev.fromState.zoom),
            nextToZoom: round2(ev.toState.zoom),
          });
        }
      }

      // Pass 2: Consecutive framing changes with a short steady hold between them (at least one smooth move).
      for (let i = 0; i < events.length - 1; i++) {
        const a = events[i]!, b = events[i + 1]!;
        if ((a.kind === "cut" && consumedCuts.has(i)) || (b.kind === "cut" && consumedCuts.has(i + 1))) continue;
        const gap = b.from - a.to;
        if (gap < -1e-4) continue;
        if (opaqueCutawayBetween(trackOrder, a.to, b.from)) continue;
        // A cut right at the end of a move is one change of framing, told above where it snaps.
        const short = gap < holdUnder - 1e-4 && (gap > SNAP_MARGIN || (a.kind === "move" && b.kind === "move"));
        const next = b.kind === "cut" ? b.endClipId : b.startClipId;
        const held = () => found.push({
          issue: "shortHold", from: round3(a.to), to: round3(b.from), mediaId, clip: a.endClipId,
          ...(next !== a.endClipId && { nextClip: next }), gap: round3(Math.max(0, gap)),
          fromZoom: round2(a.fromState.zoom), toZoom: round2(a.toState.zoom), nextFromZoom: round2(b.fromState.zoom), nextToZoom: round2(b.toState.zoom),
        });
        if (a.kind === "cut" && b.kind === "cut") { if (short) held(); continue; }

        const dirA = zoomDir(a.fromState, a.toState);
        const dirB = zoomDir(b.fromState, b.toState);

        // Zoom out and quickly back in (or fleeting zoom-in immediately pulled back out).
        if ((dirA === "out" && dirB === "in" && gapSeconds > 0 && gap < gapSeconds - 1e-4) ||
            (dirA === "in" && dirB === "out" && gapSeconds > 0 && gap < Math.min(STUTTER_GAP, gapSeconds) - 1e-4)) {
          found.push({
            issue: "quickReversal",
            from: round3(a.from),
            to: round3(b.to),
            mediaId,
            clip: a.endClipId,
            ...(b.startClipId !== a.endClipId && { nextClip: b.startClipId }),
            gap: round3(Math.max(0, gap)),
            fromZoom: round2(a.fromState.zoom),
            toZoom: round2(a.toState.zoom),
            nextFromZoom: round2(b.fromState.zoom),
            nextToZoom: round2(b.toState.zoom),
          });
          continue;
        }

        // Two smooth moves in the same zoom direction separated by a brief stutter pause (< 1 s).
        if (a.kind === "move" && b.kind === "move" && dirA === dirB && dirA !== "pan" && gap < STUTTER_GAP - 1e-4) {
          found.push({
            issue: "doubleMove",
            from: round3(a.from),
            to: round3(b.to),
            mediaId,
            clip: a.endClipId,
            ...(b.startClipId !== a.endClipId && { nextClip: b.startClipId }),
            gap: round3(Math.max(0, gap)),
            fromZoom: round2(a.fromState.zoom),
            toZoom: round2(a.toState.zoom),
            nextFromZoom: round2(b.fromState.zoom),
            nextToZoom: round2(b.toState.zoom),
          });
        } else if (short) held();
      }
    }
  }

  return found.sort((a, b) => a.from - b.from || a.to - b.to);
}

/**
 * Only the camera-motion issues this edit introduced or changed, anchored on the recording's source clock so unrelated
 * earlier ripple edits don't re-report pre-existing issues elsewhere.
 */
export function newCameraMotions(
  before: Timeline | null,
  after: Timeline,
  media: readonly MediaAsset[],
  canvas: { width: number; height: number },
  opts: CameraMotionOptions = {},
): CameraMotionIssue[] {
  // Saving captions can clone every track. Camera motion depends only on the ordered video tracks,
  // and both scans use the same source metadata, canvas and options.
  const videoTracks = (tl: Timeline) => tl.tracks.filter(t => t.kind === "video");
  if (before && sameJson(videoTracks(before), videoTracks(after))) return [];

  const current = cameraMotions(after, media, canvas, opts);
  if (!before || !current.length) return current;
  const previous = cameraMotions(before, media, canvas, opts);
  if (!previous.length) return current;

  const clipIndex = (tl: Timeline) => {
    const clips = new Map<string, MediaClip>();
    for (const track of tl.tracks) for (const clip of track.clips) if (clip.kind === "media") clips.set(clip.id, clip);
    return clips;
  };
  const sigOf = (clips: Map<string, MediaClip>, item: CameraMotionIssue) => {
    const anchor = item.snapAt ?? item.from;
    const primary = item.snapAt !== undefined && item.nextClip ? clips.get(item.nextClip) : clips.get(item.clip);
    const fallback = clips.get(item.clip) ?? (item.nextClip ? clips.get(item.nextClip) : undefined);
    const c = primary && anchor >= primary.timelineIn - 0.05 && anchor <= clipEnd(primary) + 0.05 ? primary : fallback;
    const src = c && anchor >= c.timelineIn - 0.05 && anchor <= clipEnd(c) + 0.05
      ? (c.sourceIn + Math.max(0, anchor - c.timelineIn) * (c.speed ?? 1)).toFixed(1)
      : anchor.toFixed(1);
    return `${item.issue}|${item.mediaId}@${src}|${item.fromZoom}>${item.toZoom}|${item.nextFromZoom ?? ""}>${item.nextToZoom ?? ""}`;
  };
  const priorClips = clipIndex(before), currentClips = clipIndex(after);
  const had = new Set(previous.map(r => sigOf(priorClips, r)));
  return current.filter(r => !had.has(sigOf(currentClips, r)));
}

export const CAMERA_MOTION_NEXT =
  "Each item in cameraMotion is a double, snapped, or back-to-back camera/framing move on a visible recording (`clip` → `nextClip`): " +
  "`doubleMove` repeats a zoom in the same direction (either after snapping back at `snapAt`, such as an orphaned zoom-out left on the next clip when a graphic moved earlier, or after a brief pause `gap`); " +
  "`snapMove` jumps abruptly at `snapAt` directly into or out of a smooth move; " +
  "`quickReversal` zooms out and quickly zooms back in (or zooms in and pulls right back out) after only `gap` s steady. " +
  "Clear any leftover move outside the shifted range (resetting `nextClip` or extending `timeline_framing`'s `to` through it), glide directly from one framing to the next instead of dipping out to wide and back in, or leave a longer steady beat between moves.";
