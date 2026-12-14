import {
  buildFilterGraph, captureRgbFrames, FFMPEG_BASE_ARGS, ffSeconds, LOCAL_MEDIA_INPUT, packSheet, type GraphOptions,
} from "@scarlet/render";
import type { Project, Timeline } from "@scarlet/timeline";
import { transientSample } from "./pictureSample.js";

type Input = { file: string; origin: number } | { project: Project; timeline: Timeline; options: GraphOptions & { height: number } };

/** Area average for the small colour comparison. Keep the originals for the review. */
function halfSize(rgb: Buffer) {
  const smaller = new Uint8Array(192 * 108 * 3);
  const stride = 384 * 3;
  let i = 0;
  for (let y = 0; y < 216; y += 2) {
    for (let x = 0; x < stride; x += 6) {
      for (let j = y * stride + x; j < y * stride + x + 3; j++) {
        smaller[i++] = (rgb[j]! + rgb[j + 3]! + rgb[j + stride]! + rgb[j + stride + 3]! + 2) >> 2;
      }
    }
  }
  return smaller;
}

/** One read of a placement: early, late, exit and a brief change between them, in time order.
 * Both inputs are renders on the project frame clock. Frame numbers below are relative to first. */
export async function overviewSheet(first: number, end: number, fps: number, source: Input, signal: AbortSignal) {
  const count = end - first, duration = count / fps;
  const frame = (t: number) => Math.min(count - 1, Math.round(t * fps));
  const fixed = new Set([frame(duration * .24), frame(duration * .76), frame(duration - Math.min(.16, duration * .09))]);
  const middle = frame(duration / 2);
  const inset = Math.min(.5, duration * .08);
  const scan = new Set<number>();
  for (let t = inset + .125; t < duration - inset; t += .25) scan.add(frame(t));
  const wanted = [...new Set([...fixed, middle, ...scan])].sort((a, b) => a - b);
  // A flat sum of 480 terms overflows FFmpeg's expression depth at the two-minute window limit.
  const groups: string[] = [];
  for (let i = 0; i < wanted.length; i += 24) groups.push("(" + wanted.slice(i, i + 24).map(n => `eq(n,${n})`).join("+") + ")");
  const pictureFilter = `select='${groups.join("+")}',scale=384:216:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=area,`
    + "pad=384:216:(ow-iw)/2:(oh-ih)/2,setsar=1,format=rgb24";
  const range = { start: first / fps, end: end / fps };
  const graph = "project" in source ? await buildFilterGraph(source.project, source.timeline, range, {
    ...source.options, width: source.options.height * source.project.settings.width / source.project.settings.height,
    signal, pictureOnly: true, pictureFilter,
  }) : undefined;
  try {
    // Seek just before the first frame so a fractional-rate timestamp rounded to microseconds still includes it.
    const input = "file" in source ? ["-ss", ffSeconds(Math.max(0, range.start - source.origin - .25 / fps)), "-t", String(duration + .25 / fps),
      ...LOCAL_MEDIA_INPUT, "-i", source.file, "-map", "0:v:0", "-an", "-vf", pictureFilter] : graph!.args;
    const frames = new Map<number, Buffer>();
    const measure = transientSample();
    const recent: Array<{ n: number; rgb: Buffer }> = [];
    let extra: typeof recent[number] | undefined;
    let scanned = 0;
    const decoded = await captureRgbFrames([...FFMPEG_BASE_ARGS, ...input, "-fps_mode", "passthrough", "-threads", "1"],
      { width: 384, height: 216, signal }, (index, rgb) => {
        const n = wanted[index]!;
        if (fixed.has(n) || n === middle) frames.set(n, rgb);
        if (!scan.has(n)) return;
        measure.push(halfSize(rgb));
        recent.push({ n, rgb });
        // A sample's score becomes available two samples later.
        if (recent.length > 2) {
          const center = recent.shift()!;
          if (measure.best()?.index === scanned - 2) extra = center;
        }
        scanned++;
      });
    if (decoded !== wanted.length) throw new Error("Incomplete overview pictures.");
    if (extra && !fixed.has(extra.n)) {
      if (!fixed.has(middle)) frames.delete(middle);
      frames.set(extra.n, extra.rgb);
    }
    const indices = [...frames.keys()].sort((a, b) => a - b);
    return await packSheet(indices.map(n => frames.get(n)!), indices.map(n => (first + n) / fps), "overview", signal);
  } finally { await graph?.cleanup(); }
}
