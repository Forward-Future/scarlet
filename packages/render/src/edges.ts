/**
 * Thin strips along the edges of a frame of the edit: the background left showing by a picture a pixel or two short of
 * the frame, or a dark edge the recording itself has (a browser's toolbar, a capture's border) that a crop kept. A
 * reviewer on a light page catches them; on Scarlet's dark one they blend in, and the editor found them only after
 * publishing (2026-12-04). A crop of 0.15% off the top was a 1.6 px gap the framing check called rounding, and the
 * render showed it as 2 px of black along the bottom. Reading the frame finds what the viewer sees, whatever made it.
 */
import type { Project, Timeline, TimeRange } from "@scarlet/timeline";
import { buildFilterGraph, type GraphOptions } from "./graph.js";
import { FFMPEG_BASE_ARGS, even, resolveFfmpeg, runCapture, withStreamInfoFallback } from "./exec.js";
import { CaptionPictures } from "./nativeCaptions.js";
import { nativeFrameBinary, renderNativeFrames } from "./nativeFrames.js";

export type EdgeSide = "top" | "bottom" | "left" | "right";

/** How many pixels deep each strip is, for the sides that have one. */
export type EdgeStrips = Partial<Record<EdgeSide, number>>;

/** Two lines within this many levels of their medians are the same shade. */
const SAME = 12;
/** A line is flat when this share of it is within `SAME` of its median. */
const FLAT = 0.9;
/** A strip stands out from the picture inside it by this many levels (of 255) or more. */
const CONTRAST = 40;
/** Deeper than this share of the frame, a flat band is a layout (letterboxing, a split screen), not a sliver. */
const DEEPEST = 0.03;

interface Line { median: number; flat: boolean }

/** The median and flatness of the values `at(0..length-1)`. */
function lineOf(length: number, at: (i: number) => number): Line {
  const counts = new Uint32Array(256);
  for (let i = 0; i < length; i++) counts[at(i)]!++;
  let median = 0;
  for (let seen = 0, half = length / 2; median < 256; median++) if ((seen += counts[median]!) >= half) break;
  let near = 0;
  for (let v = Math.max(0, median - SAME); v <= Math.min(255, median + SAME); v++) near += counts[v]!;
  return { median, flat: near >= FLAT * length };
}

/**
 * The flat strips along each edge of an 8-bit grey frame (`width` × `height`, rows top to bottom) that differ from the
 * picture just inside them. A frame whose edge is as dark as what's inside it, as a dark scene or page is, has none.
 */
export function edgeStrips(gray: Uint8Array, width: number, height: number): EdgeStrips {
  return stripsOf(at => gray[at]!, width, height);
}

/** `edgeStrips`, reading each pixel's shade as it is asked for: only the lines along the edges are. */
function stripsOf(shade: (at: number) => number, width: number, height: number): EdgeStrips {
  const found: EdgeStrips = {};
  const sides: Array<[EdgeSide, number, number, (line: number, i: number) => number]> = [
    ["top", height, width, (line, i) => shade(line * width + i)],
    ["bottom", height, width, (line, i) => shade((height - 1 - line) * width + i)],
    ["left", width, height, (line, i) => shade(i * width + line)],
    ["right", width, height, (line, i) => shade(i * width + width - 1 - line)],
  ];
  for (const [side, depth, length, pixel] of sides) {
    const deepest = Math.max(4, Math.ceil(depth * DEEPEST));
    if (deepest + 4 >= depth / 2) continue;
    const line = (n: number) => lineOf(length, i => pixel(n, i));
    const edge = line(0);
    if (!edge.flat) continue;
    // What the picture is just past the deepest sliver: four lines read as one.
    const inside = lineOf(length * 4, i => pixel(deepest + 1 + Math.floor(i / length), i % length));
    if (Math.abs(edge.median - inside.median) < CONTRAST) continue;
    let lines = 1;
    for (; lines <= deepest; lines++) {
      const next = line(lines);
      // A line blended between the strip and the picture belongs to the one it is nearer.
      if (!next.flat || Math.abs(next.median - edge.median) >= Math.abs(next.median - inside.median)) break;
    }
    if (lines <= deepest) found[side] = lines;
  }
  return found;
}

type FrameInputs = Pick<GraphOptions, "pictureSource" | "decoder" | "fontDirs" | "lutRoots" | "transitionPacks" | "chromePath" | "captionRenderer">;

/** The strips along the edges of a frame of the edit, read at the video's own size. `nativeFrames` as in `renderTimelineFrame`. */
export async function timelineEdgeStrips(project: Project, timeline: Timeline, range: TimeRange, mediaRoot: string, signal?: AbortSignal,
  inputs?: FrameInputs & { nativeFrames?: boolean }): Promise<EdgeStrips> {
  if (inputs?.nativeFrames && nativeFrameBinary()) {
    const width = even(project.settings.width), height = even(project.settings.height);
    const captions = new CaptionPictures(inputs);
    try {
      for await (const bgra of renderNativeFrames(project, timeline, {
        mediaRoot, start: range.start, count: 1, width, height, format: "bgra", pictureSource: inputs.pictureSource, lutRoots: inputs.lutRoots, captions, signal, check: true,
      })) return stripsOf(at => Math.round(0.0722 * bgra[at * 4]! + 0.7152 * bgra[at * 4 + 1]! + 0.2126 * bgra[at * 4 + 2]!), width, height);
    } catch {
      // What the helper can't draw, or failed to, the reference path below does.
      signal?.throwIfAborted();
    } finally {
      await captions.close();
    }
  }
  const { gray, width, height } = await renderTimelineGray(project, timeline, range, mediaRoot, signal, inputs);
  return edgeStrips(gray, width, height);
}

/** A frame of the edit at full size as 8-bit grey, drawn as `renderTimelineFrame` draws it. */
export async function renderTimelineGray(project: Project, timeline: Timeline, range: TimeRange, mediaRoot: string, signal?: AbortSignal,
  inputs?: FrameInputs) {
  const graph = await buildFilterGraph(project, timeline, range, {
    ...inputs, mediaRoot, signal, singleFrame: true, indexedInputs: true, rowThreads: true,
  });
  try {
    const gray = await withStreamInfoFallback(graph.args, signal, async inputArgs => {
      const { stdout } = await runCapture(resolveFfmpeg(), [
        ...FFMPEG_BASE_ARGS, ...inputArgs, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1",
      ], { signal });
      if (!stdout.length) throw new Error(`No timeline frame at ${range.start}s`);
      return stdout;
    });
    // The graph draws on even dimensions.
    const width = even(project.settings.width), height = even(project.settings.height);
    if (gray.length !== width * height) throw new Error(`A frame of ${gray.length} bytes isn't ${width} × ${height}`);
    return { gray, width, height };
  } finally {
    await graph.cleanup();
  }
}
