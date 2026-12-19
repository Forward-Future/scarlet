import type { GraphicRenderResponse } from "@scarlet/shared";
import { round3 } from "./analysis.js";
import type { FramingSpecInput } from "./framing-plan.js";
import { mirrored, type FramingResult } from "./framing.js";

/** One settled, full-canvas view. Moving crops need separate subject measurements. */
export interface CameraCheck {
  spec: FramingSpecInput;
  shot: FramingResult["frames"][number];
  version: string;
}

/** Invert the preview crop before centering the marked subject in the open
 * space. A matching pair of source and canvas strips slides the full-height
 * picture without magnifying it. The graphic must provide the exposed edge. */
export function clearanceOption(check: CameraCheck, result: GraphicRenderResponse) {
  const { spec, shot } = check;
  const { checkAt, keepClear, checks } = result;
  if (!keepClear?.length || checkAt === undefined || check.version !== result.checkVersion ||
      spec.framings.length !== 1 || spec.framings[0]!.within || spec.framings[0]!.inset ||
      shot.region || shot.notOnPicture || shot.covers.length || shot.at !== shot.settles ||
      Math.abs(shot.at - checkAt) > 1 / result.fps) return;
  const span = Math.min(result.duration, shot.holds);
  const samples = checks.filter(c => c.time < span && c.opaqueBox);
  const over = Math.min(0.75, span / 2);
  const hold = samples.find(c => c.time >= over && c.coveredPercent?.some(p => p > 0));
  if (!hold) return;
  const left = Math.min(...samples.map(c => c.opaqueBox!.left));
  const right = Math.max(...samples.map(c => c.opaqueBox!.right));
  // A graphic straddling center doesn't define one clear side.
  if (left < 0.5 && right > 0.5) return;
  const onRight = left >= 0.5;
  const room = onRight ? left : 1 - right;
  const [l, , r] = mirrored(shot.frame, shot);
  const sourceX = (x: number) => l + (r - l) * x / 100;
  const start = sourceX(Math.min(...keepClear.map(b => b[0]!)));
  const end = sourceX(Math.max(...keepClear.map(b => b[2]!)));
  const gap = (room - (end - start)) / 2;
  if (gap <= 0) return;
  const shift = round3(100 * (onRight ? start - gap : 1 - end - gap));
  const width = round3(100 - shift);
  if (shift <= 0 || width <= 0 || width / 100 <= room) return;
  const stripLeft = [0, 0, width, 100], stripRight = [shift, 0, 100, 100];
  // A mirrored shot plays the other side of its source there.
  const fromRight = onRight !== !!shot.flipX;
  const framing: FramingSpecInput = {
    mediaId: spec.mediaId, trackId: spec.trackId, to: Math.min(spec.to ?? Infinity, checkAt + span),
    framings: [{ at: checkAt, over, ease: "cubicOut", show: fromRight ? stripRight : stripLeft, region: onRight ? stripLeft : stripRight }],
  };
  return { framing, time: checkAt + hold.time, direction: onRight ? "left" : "right", estimatedGapPercent: round3(gap * 100) };
}
