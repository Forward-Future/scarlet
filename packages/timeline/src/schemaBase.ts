/**
 * Scarlet cut-list schema.
 *
 * All times are seconds (floating point) on the project timeline or in source
 * media. Frame snapping happens at render time using the project frame rate.
 * Agents think in seconds (transcripts are in seconds), so the format does too.
 *
 * Positions and sizes in transforms are normalized to the project canvas:
 * x/y are offsets from center in units of canvas width/height (0 = centered,
 * 0.5 = half a canvas to the right/down). scale 1 = fit source to canvas.
 *
 * The schema is split by subject: these shared primitives, media and transcripts (`mediaSchema`), clips, tracks and
 * the timeline (`timelineSchema`), the project (`projectSchema`), and changes and notes (`changeSchema`).
 */
import { z } from "zod/v3";
import { parseColor } from "./color.js";

/** CSS's rgba(0, 0, 0, 0.72) as the #000000B8 a project keeps. A model writes it so first, and four of five edits had their captions refused for it (2026-12-17). */
function fromCss(value: string): string {
  const css = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:\s*[,/]\s*([\d.]+)(%)?)?\s*\)$/i.exec(value.trim());
  if (!css) return value;
  const rgb = css.slice(1, 4).map(Number), alpha = css[4] === undefined ? 1 : Number(css[4]) / (css[5] ? 100 : 1);
  if (rgb.some(level => level > 255) || !(alpha >= 0 && alpha <= 1)) return value;
  return `#${[...rgb, ...(alpha < 1 ? [Math.round(alpha * 255)] : [])].map(level => level.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

export const RenderColor = z.string().transform(fromCss).refine((value) => !!parseColor(value),
  "invalid render color: give #RRGGBB, #RRGGBBAA with the opacity last (#000000B3 is black at 70%), or a color name");

export const Id = z.string().min(1);

export const Seconds = z.number().finite().min(0);

export const TimeRange = z
  .object({
    start: Seconds,
    end: Seconds,
  })
  .refine((r) => r.end >= r.start, { message: "end must be >= start" });
export type TimeRange = z.infer<typeof TimeRange>;
