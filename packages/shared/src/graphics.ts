/** Graphics Scarlet draws from a page, and the project's style guide. */
import { z } from "zod/v3";
import { clipEnd, Id, type ClipMask, type KeyframeEase, type MaskKeyframePatch, type MediaAsset, type Timeline } from "@scarlet/timeline";

/** Phrases the model wants to locate in a web capture. */
export const CapturePhrases = z.array(z.string().trim().min(1).max(300)).min(1).max(8);

export const GraphicFieldValue = z.union([
  z.string().max(10_000),
  z.array(z.string().max(2_000)).max(24),
  z.number().finite(),
  z.boolean(),
]);
export type GraphicFieldValue = z.infer<typeof GraphicFieldValue>;

export const GraphicReplacement = z.object({
  find: z.string().min(1).max(4_000),
  replace: z.string().max(10_000),
  all: z.boolean().optional(),
});
export type GraphicReplacement = z.infer<typeof GraphicReplacement>;

/**
 * POST /projects/:id/graphics, the `options` field of the multipart form; the page is either the `html` file field
 * or instantiated server-side from a saved style-guide HTML graphic (`styleGuideId` + `graphicId` + `fields`/`replacements`),
 * and any `asset` file fields are files it links to by relative path (the part's filename).
 */
export const GraphicRenderRequest = z.object({
  /** Rectangles in the final picture, in percent after camera framing. */
  keepClear: z.array(z.array(z.number().min(0).max(100)).length(4)
    .refine(b => b[0]! < b[2]! && b[1]! < b[3]!, "Use [left, top, right, bottom] with positive width and height")).min(1).max(8).optional(),
  /** The graphic this one revises: its files come along. */
  basedOn: Id.optional(),
  /** How its animation fits another length: all of it scaled, or its own clock kept. Without it, the picture of a saved shot stretches only where it sits still. */
  retime: z.enum(["stretch", "keep"]).optional(),
  /** Library style guide id (or @slug) owning `graphicId`, to instantiate a saved HTML graphic without resending its HTML. */
  styleGuideId: z.string().trim().min(1).max(120).optional(),
  /** Saved HTML graphic id (or name) inside `styleGuideId`. */
  graphicId: z.string().trim().min(1).max(120).optional(),
  /** Slot values substituted into `styleGuideId`/`graphicId` on the server (e.g. headline, excerpt, highlight, ticker). */
  fields: z.record(GraphicFieldValue).optional(),
  /** Exact text replacements applied on the server to `styleGuideId`/`graphicId` when custom HTML has no declared slots. */
  replacements: z.array(GraphicReplacement).max(60).optional(),
  duration: z.number().positive().max(600).optional(),
  width: z.number().int().positive().max(8192).optional(),
  height: z.number().int().positive().max(8192).optional(),
  /** The size of the place a saved shot gives this page, when that isn't the whole video: a page that sets out no size of its own is drawn at it. */
  place: z.object({ width: z.number().int().positive().max(8192), height: z.number().int().positive().max(8192) }).optional(),
  /** The size the video shows it at, 1 for its page filling the frame: how large its text comes out. */
  shownAt: z.number().positive().max(20).optional(),
  fps: z.number().positive().max(120).optional(),
  name: z.string().trim().min(1).max(200).optional(),
  /** Timeline seconds to lay the check pictures over, on the head (or `checkVersion`) timeline. */
  checkAt: z.number().nonnegative().optional(),
  /** Saved timeline version `checkOps` apply to (defaults to the project head). */
  checkVersion: z.string().trim().min(1).max(120).optional(),
  /** Unsaved timeline ops (e.g. planned camera framing) applied only in memory when drawing check pictures. */
  checkOps: z.array(z.record(z.unknown())).max(2000).optional(),
  /** Seconds into the graphic to check. Defaults include the camera moves at either end. */
  checkTimes: z.array(z.number().nonnegative()).max(6).optional(),
  /** Return the check pictures (JPEG), for a model that can see them. */
  pictures: z.boolean().optional(),
  provenance: z.object({ name: z.string().optional(), model: z.string().optional(), prompt: z.string().max(4000).optional() }).optional(),
});
export type GraphicRenderRequest = z.infer<typeof GraphicRenderRequest>;

type CameraMove = { start: number; end: number };
export type PanelExit = CameraMove & { dx: number; ease: KeyframeEase };

/** Signed travel in canvas widths when a full-height side panel closes. */
function panelTravel(base: ClipMask, from: MaskKeyframePatch, to: MaskKeyframePatch) {
  const edges = (mask: MaskKeyframePatch) => {
    const x = mask.x ?? base.x ?? .5, half = (mask.width ?? base.width ?? 1) / 2;
    const y = mask.y ?? base.y ?? .5, height = mask.height ?? base.height ?? 1;
    return { left: x - half, right: x + half, fullHeight: height / 2 >= Math.max(y, 1 - y) - 1e-6 };
  };
  const before = edges(from), after = edges(to);
  if (!before.fullHeight || !after.fullHeight || Math.abs(after.left) > 1e-6 || Math.abs(after.right - 1) > 1e-6) return 0;
  if (Math.abs(before.right - 1) < 1e-6 && before.left > 0) return -before.left;
  if (Math.abs(before.left) < 1e-6 && before.right < 1) return 1 - before.right;
  return 0;
}

/** The camera glides touching a graphic on the preview or saved timeline. A move crossing a cut
 * keeps its original keyframe times on both pieces, even when one key falls outside the clip. */
export function graphicEdgeMoves(timeline: Timeline, media: readonly MediaAsset[], from: number, to: number, fps: number, graphicClipId?: string) {
  const frame = 1 / fps;
  const videos = new Set(media.filter(m => m.kind === "video").map(m => m.id));
  let entry: CameraMove | undefined, exit: CameraMove | undefined;
  let panelExit: PanelExit | undefined;
  for (const track of timeline.tracks) {
    if (track.hidden || track.kind !== "video") continue;
    if (graphicClipId && track.clips.some(c => c.id === graphicClipId)) break;
    for (const clip of track.clips) {
      if (clip.kind !== "media" || clip.enabled === false || clip.opacity <= 0 || !clip.keyframes?.length || !videos.has(clip.mediaId)) continue;
      const first = clip.timelineIn, last = clipEnd(clip);
      const covers = (at: number) => first <= at + frame && last >= at - frame;
      if (!covers(from) && !covers(to)) continue;
      // A full-height split opens along the edge of the camera mask. Its travel
      // can be quite different from the pan of the picture inside that mask.
      if (covers(to) && clip.mask?.shape === "rect" && !clip.mask.invert) {
        const base = clip.mask;
        const masks = clip.keyframes.filter(k => k.mask).sort((a, b) => a.time - b.time);
        for (let i = 1; i < masks.length; i++) {
          const a = masks[i - 1]!, b = masks[i]!;
          const start = first + a.time, end = first + b.time;
          if (a.ease === "hold" || end - start <= frame || start < from || start >= last ||
              end <= first || Math.abs(end - to) > frame) continue;
          const dx = panelTravel(base, a.mask!, b.mask!);
          if (Math.abs(dx) > 1e-6 && Math.abs(dx) < 1) panelExit = { start, end, dx, ease: a.ease };
        }
      }
      const keys = clip.keyframes.filter(k => !k.mask || Object.keys(k.transform).length).sort((a, b) => a.time - b.time);
      for (let i = 1; i < keys.length; i++) {
        const a = keys[i - 1]!, b = keys[i]!;
        const start = first + a.time, end = first + b.time;
        if (a.ease === "hold" || end - start <= frame || end <= first || start >= last) continue;
        const moves = (["x", "y", "scale"] as const).some(key => {
          const base = clip.transform?.[key] ?? (key === "scale" ? 1 : 0);
          return (a.transform[key] ?? base) !== (b.transform[key] ?? base);
        });
        if (!moves) continue;
        const touches = (at: number) => covers(at) && at >= start - frame && at <= end + frame;
        if (touches(from) && (!entry || Math.abs(start - from) < Math.abs(entry.start - from))) entry = { start, end };
        if (touches(to) && (!exit || Math.abs(end - to) < Math.abs(exit.end - to))) exit = { start, end };
      }
    }
  }
  return { entry, exit: panelExit ?? exit, panelExit };
}

const GraphicBox = z.object({ left: z.number(), top: z.number(), right: z.number(), bottom: z.number() });
const GraphicCheck = z.object({
  /** Seconds into the graphic. */
  time: z.number(),
  /** The part of the frame the graphic covers at that moment, as fractions of the frame; null when nothing shows. */
  box: GraphicBox.nullable(),
  /** Bounds of solid pixels only, excluding transparent margins, fades and soft shadows. */
  opaqueBox: GraphicBox.optional(),
  /** Percent obscured by solid pixels in each requested rectangle, in order. */
  coveredPercent: z.array(z.number()).optional(),
  /** How tall most of the text on the graphic is then, in percent of the video's height, with the graphic at its own size. */
  textTall: z.number().optional(),
  /** Same moment and camera framing without the new overlay, for comparison. */
  backgroundJpeg: z.string().optional(),
  /** The graphic over the picture at that moment, base64 JPEG, when pictures were asked for. */
  jpeg: z.string().optional(),
});

/** A highlight that comes on in its own time over a picture's words: which words, and the graphic's seconds it comes on and reaches their end. `until` is when those words are gone from it, faded by half or off the picture, where that is before its last frame. */
export const GraphicHighlight = z.object({ picture: z.string(), text: z.string(), from: z.number(), to: z.number(), until: z.number().optional() });
export type GraphicHighlight = z.infer<typeof GraphicHighlight>;

export const GraphicRenderResponse = z.object({
  /** Sampled layout at project resolution, without adding media. */
  previewOnly: z.literal(true).optional(),
  layout: z.object({
    pixelWidth: z.number(), pixelHeight: z.number(),
    rootWidth: z.number().optional(), rootHeight: z.number().optional(),
    largestImageWidthPercent: z.number().optional(), largestImageHeightPercent: z.number().optional(),
  }).optional(),
  /** Absent for previews and missing fonts. */
  media: z.unknown().optional(),
  /** The page Scarlet kept for this graphic, to read or revise. */
  source: z.string().optional(),
  missingFonts: z.array(z.object({ family: z.string(), sample: z.string() })),
  /** With a font missing, the common families installed here. */
  installedFonts: z.array(z.string()).optional(),
  problems: z.array(z.string()),
  checks: z.array(GraphicCheck),
  /** What of its text couldn't be read this time: how tall it is, so small words may go unsaid, or the lines of its pictures, so a crop that slices one or a highlight off its words may. */
  textUnread: z.array(z.enum(["height", "pictures"])).optional(),
  highlights: z.array(GraphicHighlight).optional(),
  keepClear: GraphicRenderRequest.shape.keepClear,
  /** Timeline seconds the checks were laid over, when there was a picture there. */
  checkAt: z.number().optional(),
  /** The saved edit behind the check pictures, even if the edit moved on while drawing. */
  checkVersion: z.string().optional(),
  width: z.number(), height: z.number(), fps: z.number(), duration: z.number(),
  /** Its design was made for `made` seconds, and the part it sits still in was drawn longer or shorter to fit. With `pace`, its way in and its way out play that many times as fast. */
  stillFitted: z.object({ made: z.number(), pace: z.number().optional() }).optional(),
  renderMs: z.number(),
  /** True when an identical rendered graphic already existed in this project and was reused without re-rendering. */
  reused: z.boolean().optional(),
});
export type GraphicRenderResponse = z.infer<typeof GraphicRenderResponse>;

/** Returned with HTTP 202 when a graphic render is still queued or drawing when a bounded wait elapses. */
export const GraphicRenderPending = z.object({
  status: z.enum(["queued", "rendering"]),
  jobId: z.string(),
  /** 1-based position in the graphic render queue while queued; 0 once actively rendering. */
  queuePosition: z.number().int().nonnegative(),
  /** Seconds elapsed since the render job was submitted. */
  elapsedSeconds: z.number().nonnegative(),
  /** 0–1 frame progress once rendering has started. */
  progress: z.number().min(0).max(1).optional(),
});
export type GraphicRenderPending = z.infer<typeof GraphicRenderPending>;

export function isGraphicRenderPending(value: unknown): value is GraphicRenderPending {
  return !!value && typeof value === "object"
    && ((value as { status?: unknown }).status === "queued" || (value as { status?: unknown }).status === "rendering")
    && typeof (value as { jobId?: unknown }).jobId === "string";
}

/** PUT /projects/:id/style-guide: the project's one style guide, from pasted text or a file. */
export const SaveStyleGuideRequest = z.object({
  name: z.string().trim().min(1).max(200),
  text: z.string().max(200_000).optional(),
  /** A file the editor attached to a request in this project. */
  attachmentId: Id.optional(),
}).refine(b => b.text?.trim() || b.attachmentId, { message: "Give the guide's text or the attachment it is in." });
export type SaveStyleGuideRequest = z.infer<typeof SaveStyleGuideRequest>;
