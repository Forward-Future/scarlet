/**
 * Shared framing schema, planning helper, and empty-side-shift guard used by
 * `timeline_framing`, `timeline_propose`, and `graphic_render` (in-memory preview).
 */
import { z } from "zod/v3";
import type { ScarletClient } from "@scarlet/shared";
import { clipEnd, type CubicBezier, type MediaAsset, type ProjectSettings, type Timeline } from "@scarlet/timeline";
import { round2 } from "./analysis.js";
import {
  ALIGNMENTS,
  boxInCorner,
  cornerOf,
  CORNERS,
  coverOnText,
  framingOps,
  MOVE_EASES,
  type Box,
  type Corner,
  type FramingResult,
} from "./framing.js";
import { percentBox } from "./mcp-schema.js";
import type { RecordingAreas } from "./show-area.js";

export const FramingEaseSchema = z.union([
  z.enum(MOVE_EASES),
  z.array(z.number().finite()).length(4).refine(
    ([x1, y1, x2, y2]) => x1! >= 0 && x1! <= 1 && x2! >= 0 && x2! <= 1 && y1! >= -2 && y1! <= 3 && y2! >= -2 && y2! <= 3,
    "cubic-bezier [x1, y1, x2, y2] requires x1,x2 in 0..1 and y1,y2 in -2..3",
  ),
]);

export const FramingEntrySchema = z.object({
  at: z.number().finite().nonnegative().describe("Timeline seconds where the picture starts moving to this frame"),
  show: percentBox.describe("[left, top, right, bottom] in percent of the source. The frame fits this area tightly. Include the surroundings you want visible. Under a camera inset, give only what has to stay clear of it, such as a page's text column for the height you want seen: the frame puts that beside or above the inset, wide enough to keep the lines above and below it clear too. For a specific crop, give the entire viewport in the target aspect ratio and omit align: it is used as given, with the inset over it."),
  within: percentBox.optional().describe("The area the frame may show, in the same units"),
  region: percentBox.optional().describe("Optional canvas region [left, top, right, bottom] in percent of the video this picture fills (e.g. [66.7, 0, 100, 100] for a right 1/3 column or [0, 0, 66.7, 100] for a left 2/3 panel). Whole video [0, 0, 100, 100] when omitted."),
  align: z.enum(ALIGNMENTS).optional().describe("Place `show` in the left or right half, or center it (default). Side alignment can increase the zoom and crop the bottom of `show` to fill the frame. Compare the graphic’s solid pixels against the framed subject with graphic_render keepClear."),
  over: z.number().finite().min(0).max(30).optional().describe("Seconds to move from the current framing. At the video opening, give a positive duration to move from the existing first frame. At 0:00 the default is 0.75 for left or right alignment and 0 otherwise. Elsewhere it is 1. Zero cuts straight to the frame. Your skill says which."),
  ease: FramingEaseSchema.optional().describe("How the move speeds up and settles: easeInOut, easeOut, easeIn, linear, expoOut (snappy), expoIn, expoInOut, cubicOut, cubicIn, cubicInOut, or cubic-bezier [x1, y1, x2, y2]. easeInOut when omitted; your skill says which"),
  inset: z.enum([...CORNERS, "clear"]).optional().describe("To hold one corner across cuts, name it once with `over: 0` at the start of the stretch. This replaces earlier position moves through `to` and leaves clips with animated size, crop, rotation or mask alone. Use `clear` to choose a corner clear of this frame's text."),
});

export type FramingEntryInput = z.infer<typeof FramingEntrySchema>;

export const FramingSpecSchema = z.object({
  mediaId: z.string().describe("The recording whose picture to frame"),
  trackId: z.string().optional().describe("Only its clips on this track"),
  framings: z.array(FramingEntrySchema).min(1).max(300).describe("In time order"),
  to: z.number().finite().positive().optional().describe("Timeline seconds where the last frame stops holding. Defaults to the end of the recording's last clip."),
});

export type FramingSpecInput = z.infer<typeof FramingSpecSchema>;

/**
 * The framings that hold for something. A run closes a stretch by naming the framing it goes back to where `to` ends it:
 * that one holds for no time, and refusing it sent the whole list back (8 times in 8 runs to 2026-12-14).
 */
export function framingsThatHold<Spec extends FramingSpecInput>(spec: Spec, fps: number): { spec: Spec; leftOut?: string } {
  const last = spec.framings.at(-1)!, i = spec.framings.length - 1;
  if (!i || spec.to === undefined || Math.abs(spec.to - last.at) >= 1 / fps) return { spec };
  return { spec: { ...spec, framings: spec.framings.slice(0, -1) },
    leftOut: `framings[${i}] starts at ${last.at} s, where to ends the stretch, so it was left out: the picture goes back to how it was framed before.` };
}

/**
 * How long (seconds) nothing may sit beside the speaker inside a side-shifted (`align: "left" | "right"`) camera hold
 * before a save says so and asks for `withoutVisual`. Brief breaths between back-to-back graphics pass; a shift
 * saved ahead of its graphic, or held past it, comes back with where it is empty. Whether an off-center framing
 * over empty space is wanted is the skill's and the editor's to say, so the model answers with `withoutVisual`.
 */
export const MAX_EMPTY_SIDE_SHIFT_GAP = 2.0;

export interface EmptySideShift {
  index: number;
  align: "left" | "right";
  from: number;
  to: number;
  kind: "none" | "gap";
}

function targetTrackIndex(timeline: Timeline, mediaId: string, trackId: string | undefined, at: number): number {
  if (trackId) {
    const idx = timeline.tracks.findIndex(t => t.id === trackId);
    if (idx >= 0) return idx;
  }
  const atIdx = timeline.tracks.findIndex(t =>
    t.kind === "video" && !t.hidden && t.clips.some(c =>
      c.kind === "media" && c.enabled !== false && c.mediaId === mediaId
      && c.timelineIn <= at + 1e-3 && at < clipEnd(c) + 1e-3));
  if (atIdx >= 0) return atIdx;
  return timeline.tracks.findIndex(t =>
    t.kind === "video" && !t.hidden && t.clips.some(c => c.kind === "media" && c.enabled !== false && c.mediaId === mediaId));
}

/**
 * One save's framings with the upper tracks' first: a frame is placed clear of the pictures over it as they are by
 * then. With a page listed ahead of the camera the save shrinks to a corner, the page was placed under a camera that
 * still filled the video, so nothing was kept clear of it (all 20 such saves in one edit, 2026-12-16).
 */
export function coversFirst<Spec extends FramingSpecInput>(timeline: Timeline, specs: readonly Spec[]): Spec[] {
  const track = (spec: Spec) => targetTrackIndex(timeline, spec.mediaId, spec.trackId, spec.framings[0]!.at);
  return [...specs].sort((a, b) => track(b) - track(a));
}

/**
 * Detect side-shifted (`align: "left" | "right"`) camera holds that leave empty space beside the speaker
 * with no visible graphic, overlay, B-roll, or caption clip on another track during that hold.
 */
export function findEmptySideShifts(
  timeline: Timeline,
  mediaId: string,
  trackId: string | undefined,
  framings: readonly FramingEntryInput[],
  plan: FramingResult,
): EmptySideShift[] {
  const issues: EmptySideShift[] = [];
  for (let i = 0; i < framings.length; i++) {
    const align = framings[i]!.align;
    if (align !== "left" && align !== "right") continue;
    const frame = plan.frames[i];
    if (!frame || frame.notOnPicture) continue;
    const hStart = frame.settles;
    const hEnd = frame.settles + frame.holds;
    if (hEnd - hStart <= 0.05) continue;

    const underIdx = targetTrackIndex(timeline, mediaId, trackId, hStart);
    const hasSubRegion = !!frame.region;
    const spans: Array<[number, number]> = [];
    timeline.tracks.forEach((track, idx) => {
      if (track.hidden || (track.kind !== "video" && track.kind !== "caption")) return;
      // Whole-canvas side shifts only reveal visuals placed ABOVE the framed camera track;
      // sub-canvas split regions can pair with any other visible track.
      if (underIdx >= 0 && (hasSubRegion ? idx === underIdx : idx <= underIdx)) return;
      for (const clip of track.clips) {
        if (clip.enabled === false) continue;
        if (clip.kind !== "caption" && clip.opacity <= 0) continue;
        const cStart = clip.timelineIn;
        const cEnd = clipEnd(clip);
        if (cEnd > hStart + 1e-3 && cStart < hEnd - 1e-3) {
          spans.push([Math.max(hStart, cStart), Math.min(hEnd, cEnd)]);
        }
      }
    });

    if (!spans.length) {
      issues.push({ index: i, align, from: round2(hStart), to: round2(hEnd), kind: "none" });
      continue;
    }

    spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged: Array<[number, number]> = [];
    for (const [s, e] of spans) {
      const last = merged.at(-1);
      if (last && s <= last[1] + 0.05) last[1] = Math.max(last[1], e);
      else merged.push([s, e]);
    }

    let cursor = hStart;
    for (const [s, e] of merged) {
      if (s - cursor >= MAX_EMPTY_SIDE_SHIFT_GAP) {
        issues.push({ index: i, align, from: round2(cursor), to: round2(s), kind: "gap" });
      }
      cursor = Math.max(cursor, e);
    }
    if (hEnd - cursor >= MAX_EMPTY_SIDE_SHIFT_GAP) {
      issues.push({ index: i, align, from: round2(cursor), to: round2(hEnd), kind: "gap" });
    }
  }
  return issues;
}

export function emptySideShiftError(issues: readonly EmptySideShift[], tool: "timeline_framing" | "timeline_propose"): string {
  const stretches = issues.slice(0, 6).map(issue =>
    `${issue.from.toFixed(2)}–${issue.to.toFixed(2)} s (framings[${issue.index}] align "${issue.align}")`).join(", ");
  const extra = issues.length > 6 ? `, and ${issues.length - 6} more` : "";
  const meant = `Where an off-center framing over empty space is what you mean (your skill or the editor's words say when), pass withoutVisual: true.`;
  if (tool === "timeline_propose") {
    return `Nothing sits beside the speaker at ${stretches}${extra}, so this side-shift would hold the camera off-center over empty space. ` +
      `A shift made for a graphic is saved with it: include a stretch once its graphic is placed in this save or already on the timeline. ${meant}`;
  }
  return `Nothing sits beside the speaker on the timeline at ${stretches}${extra}. ` +
    `A shift made for a graphic is saved with it: pass this framing to graphic_render to preview the graphic over the shifted camera without changing the video, ` +
    `and as \`framing\` to timeline_propose when placing the graphic, so the move and the graphic are one edit and rejecting the graphic undoes its zoom. ` +
    `timeline_framing with preview: true inspects a framing alone. ${meant}`;
}

export interface PlanFramingDeps {
  client: ScarletClient;
  projectId: string;
  recordingAreas(mediaId: string, waitSeconds?: number): Promise<RecordingAreas | undefined>;
  withoutOnce<T>(what: string, fallback: T): (err: unknown) => T;
  unavailableOnce(what: string, err: unknown): void;
}

export interface ComputedFramingPlan {
  plan: FramingResult;
  lines: Array<Array<{ text: string; box: [number, number, number, number] }> | undefined>;
  noneClear: Set<number>;
}

const fraction = (box: readonly number[]) => box.map(n => n / 100) as Box;

/**
 * Compute `framingOps` on `before` with saved `show-area` bounds and optional `screen-text` / `inset: "clear"`
 * resolution. Does NOT mutate or save anything to the timeline.
 */
export async function computeFramingPlan(
  deps: PlanFramingDeps,
  before: Timeline,
  project: { media: readonly MediaAsset[]; settings: ProjectSettings },
  spec: FramingSpecInput,
  opts: { readText?: boolean; areaWaitSeconds?: number } = {},
): Promise<ComputedFramingPlan> {
  const { mediaId, trackId, framings, to } = spec;
  const corners: Array<Corner | undefined> = framings.map(f => f.inset === "clear" ? undefined : f.inset);
  let withinOnRecord: Array<Box | undefined> = [];
  let lines: ComputedFramingPlan["lines"] = framings.map(() => undefined);
  const place = () => framingOps(
    before,
    project.media,
    project.settings,
    framings.map((f, i) => ({
      at: f.at,
      show: fraction(f.show),
      within: f.within ? fraction(f.within) : withinOnRecord[i],
      ...(f.region && { region: fraction(f.region) }),
      ...(f.align && { align: f.align }),
      over: f.over,
      ...(f.ease && { ease: f.ease as (typeof MOVE_EASES)[number] | CubicBezier }),
      inset: corners[i],
      ...(lines[i] && { lines: lines[i] }),
    })),
    { mediaId, trackId, to },
  );
  let plan = place();
  if (framings.some(f => !f.within)) {
    const areasOnRecord = await deps.recordingAreas(mediaId, opts.areaWaitSeconds ?? 5)
      .catch(deps.withoutOnce(`failed to read the areas viewers may see in ${mediaId}`, undefined));
    if (areasOnRecord?.done && areasOnRecord.areas.length) {
      withinOnRecord = framings.map((f, i) => {
        const at = plan.frames[i]?.sourceTime;
        return f.within || at === undefined
          ? undefined
          : areasOnRecord.areas.find(a => a.holds.some(([from, end]) => at >= from - 1e-6 && at < end + 1e-6))?.area;
      });
      if (withinOnRecord.some(Boolean)) plan = place();
    }
  }

  // The text on the page decides which side of an inset a frame leaves clear, and which corner is. Placed before it is
  // read, the same framing would come out another way the next time.
  const wantsClear = framings.some(f => f.inset === "clear");
  lines = await Promise.all(plan.frames.map(async (f, i) => {
    if (f.notOnPicture || !(opts.readText || f.covers.length || framings[i]!.inset === "clear")) return undefined;
    try {
      const read = await deps.client.get<{ done: boolean; spans: Array<{ text: string; box: [number, number, number, number] }> }>(
        `/projects/${encodeURIComponent(deps.projectId)}/media/${encodeURIComponent(mediaId)}/screen-text?from=${f.sourceTime}&to=${f.sourceTime + 1}&wait=${framings[i]!.inset === "clear" || f.covers.length ? 20 : 2}`);
      return read.done ? read.spans : undefined;
    } catch (err) {
      deps.unavailableOnce(`failed to read the screen text of ${mediaId} for framing`, err);
      return undefined;
    }
  }));
  if (plan.frames.some((f, i) => f.covers.length && lines[i]?.length)) plan = place();

  const home = plan.frames.map(f => f.covers[0] && cornerOf(f.covers[0]));
  const noneClear = new Set<number>();
  if (wantsClear) for (let pass = 0; pass < 3; pass++) {
    let moved = false;
    noneClear.clear();
    framings.forEach((f, i) => {
      const frame = plan.frames[i]!, spans = lines[i];
      if (f.inset !== "clear" || !spans || frame.notOnPicture || !frame.covers.length) return;
      const here = cornerOf(frame.covers[0]!);
      const chosen = [...new Set([home[i] ?? here, here, ...CORNERS])]
        .find(corner => !coverOnText(frame.frame, frame.covers.map(c => boxInCorner(c, corner)), spans));
      if (!chosen) noneClear.add(i);
      else if (chosen !== here) { corners[i] = chosen; moved = true; }
    });
    if (!moved) break;
    plan = place();
  }

  return { plan, lines, noneClear };
}
