/**
 * Sections leave in one set of colours, Rec. 709 in video range, whatever they are made of. They are joined without
 * encoding them again and the movie carries one label, so a photo (Rec. 601, full range) or a webcam's recording
 * (Rec. 601) left as it is would show in the wrong colours.
 */
import { fnum } from "./exec.js";
import { colorToRgba, ffColor } from "./graphTransform.js";
import type { PictureColor } from "./hdr.js";

/** Says that a picture is in these colours. It changes no pixel. */
export const VIDEO_COLORS = "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709";

/**
 * A section without an HDR source names no primaries and no curve, like all that are cached and those the native engine makes: only sections
 * that say the same are joined as they are.
 */
export const UNNAMED = "setparams=color_primaries=unknown:color_trc=unknown";
// Names "auto" because the options of a whole graph (`sws_flags`) count for every scaler that names nothing itself.
const CONVERT = "scale=in_color_matrix=auto:out_color_matrix=bt709:out_range=tv";

/** RGB in, the video's colours out. For what FFmpeg before 7 draws itself: it knows only Rec. 601. */
export const fromRgb = (format: string) => [CONVERT, `format=${format}`, VIDEO_COLORS];

/** A photo or logo, in the video's colours. A JPEG is in Rec. 601 and full range, a PNG in RGB. Either is converted once and then repeated. */
export const STILL_COLORS = fromRgb("yuv444p|yuva444p");

/** Filters that bring a recording into the video's colours, by what is known of how it is stored. Empty when it is in them. */
export function recordingColors({ range, matrix }: Pick<PictureColor, "range" | "matrix"> = {}, pixFmt = "yuv420p"): string[] {
  if (!range && !matrix) return [];
  // An unnamed matrix counts as the video's, at every size. A full range is left to the picture to say: FFmpeg before 7 makes the preview copy of such a recording in video range.
  const named = matrix === "unknown" ? [`setparams=${range ? "" : "range=tv:"}colorspace=bt709`] : [];
  // FFmpeg can put its own conversion before `setparams`. A scaler that changes nothing holds the place.
  if (!range && matrix === "unknown") return [...named, "scale=iw:ih"];
  // In its own format: FFmpeg's way straight to one with alpha is several times slower and less exact.
  return [...named, CONVERT, `format=${pixFmt.replace("yuvj", "yuv")}`, "setparams=range=tv:colorspace=bt709"];
}

/** A colour as FFmpeg before 7 has to be told it, to draw text in it in Rec. 709. It turns every colour into Rec. 601's numbers. */
export function rec601Ink(color: string): string {
  const { r, g, b, alpha } = colorToRgba(color, [-1, -1, -1]);
  if (r < 0) return ffColor(color);
  const y = .2126 * r + .7152 * g + .0722 * b, u = (b - y) / 1.8556, v = (r - y) / 1.5748;
  const hex = [y + 1.402 * v, y - .344136 * u - .714136 * v, y + 1.772 * u]
    .map(x => Math.round(Math.min(255, Math.max(0, x))).toString(16).padStart(2, "0")).join("");
  return `0x${hex}${alpha < 1 ? `@${fnum(alpha, 4)}` : ""}`;
}
