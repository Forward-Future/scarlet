import type { GradeMask } from "@scarlet/timeline";
import type { ColorFrame } from "./color-analysis.js";

type Frame = ColorFrame & { time: number };
type Patch = { x: number; y: number; w: number; h: number };
const grid = 16;
const round = (v: number) => Math.round(v * 1e5) / 1e5;

// A small luminance template, standardized so that a change in exposure needn't move a mask.
function template(frame: Frame, p: Patch, values: Float64Array) {
  let sum = 0, squares = 0;
  for (let y = 0; y < grid; y++) {
    const row = Math.floor(p.y + (y + .5) * p.h / grid) * frame.width;
    for (let x = 0; x < grid; x++) {
      const i = 3 * (row + Math.floor(p.x + (x + .5) * p.w / grid));
      const l = (frame.rgb[i]! + 2 * frame.rgb[i + 1]! + frame.rgb[i + 2]!) / 4;
      values[y * grid + x] = l;
      sum += l;
      squares += l * l;
    }
  }
  const mean = sum / values.length;
  const norm = Math.sqrt(Math.max(0, squares - sum * mean));
  for (let i = 0; i < values.length; i++) values[i] = norm ? (values[i]! - mean) / norm : 0;
  return norm;
}

/** Track a selected patch between the supplied frames. Provide evidence even when motion is ambiguous. */
export function trackColor(frames: Frame[], area: number[], search: number) {
  const first = frames[0]!;
  const { width, height } = first;
  let patch: Patch = { x: area[0]! * width / 100, y: area[1]! * height / 100,
    w: (area[2]! - area[0]!) * width / 100, h: (area[3]! - area[1]!) * height / 100 };
  if (patch.w < 4 || patch.h < 4) throw new Error("Choose a larger area with visible detail to track.");
  const keyframes: NonNullable<GradeMask["keyframes"]> = [];
  const scores: { time: number; correlation: number; margin: number }[] = [];
  const anchor = new Float64Array(grid * grid), previous = anchor.slice(), sample = anchor.slice();
  if (!template(first, patch, anchor)) throw new Error("The selected area is uniform. Include a visible edge or texture.");
  previous.set(anchor);
  const radius = Math.ceil(Math.max(width, height) * search / 100);
  for (const frame of frames) {
    if (frame.width !== width || frame.height !== height) throw new Error("Track a single shot at a consistent size.");
    if (frame !== first) {
      const step = Math.max(1, Math.ceil(radius / 24));
      let best = patch, score = -Infinity, leastMotion = Infinity;
      const coarse: { x: number; y: number; score: number }[] = [];
      function scan(center: Patch, extent: number, stride: number, scales: number[], collect: boolean) {
        for (const scale of scales) {
          const w = center.w * scale, h = center.h * scale;
          if (w < 4 || h < 4) continue;
          for (let dy = -extent; dy <= extent; dy += stride) for (let dx = -extent; dx <= extent; dx += stride) {
            const x = center.x + (center.w - w) / 2 + dx, y = center.y + (center.h - h) / 2 + dy;
            if (x < 0 || y < 0 || x + w > width || y + h > height) continue;
            const mx = x - patch.x + (w - patch.w) / 2, my = y - patch.y + (h - patch.h) / 2;
            if (Math.max(Math.abs(mx), Math.abs(my)) > radius + 1e-8) continue;
            if (!template(frame, { x, y, w, h }, sample)) continue;
            let corr = 0;
            for (let i = 0; i < sample.length; i++) corr += sample[i]! * (.7 * previous[i]! + .3 * anchor[i]!);
            if (collect) coarse.push({ x, y, score: corr });
            // Repeated patterns can match equally well in many places, including the current one.
            const motion = mx * mx + my * my + (w - patch.w) ** 2 + (h - patch.h) ** 2;
            if (corr > score || (corr === score && motion < leastMotion)) {
              best = { x, y, w, h };
              score = corr;
              leastMotion = motion;
            }
          }
        }
      }
      scan(patch, Math.floor(radius / step) * step, step, [1], true);
      scan(best, step, 1, [1, .95, 1.05, .9, 1.1], false);
      if (Number.isFinite(score)) {
        patch = best;
        template(frame, patch, previous);
      } else score = 0;
      const rival = coarse.reduce((v, c) => Math.abs(c.x - patch.x) > patch.w / 3 || Math.abs(c.y - patch.y) > patch.h / 3
        ? Math.max(v, c.score) : v, -Infinity);
      scores.push({ time: frame.time, correlation: round(score), margin: Number.isFinite(rival) ? round(score - rival) : 0 });
    }
    keyframes.push({ time: frame.time, box: [patch.x / width, patch.y / height,
      (patch.x + patch.w) / width, (patch.y + patch.h) / height].map(round) });
  }
  return { mask: { keyframes }, scores };
}
