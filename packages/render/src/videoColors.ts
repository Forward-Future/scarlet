/**
 * Sections leave in one set of colours, Rec. 709 in video range, whatever they are made of. They are joined without
 * encoding them again and the movie carries one label, so a photo (Rec. 601, full range) or a webcam's recording
 * (Rec. 601) left as it is would show in the wrong colours.
 */
import { fnum } from "./exec.js";
import { colorToRgba, ffColor } from "./graphTransform.js";
import { unnamedMatrix, type ProbeResult } from "./probe.js";

/** Says that a picture is in these colours. It changes no pixel. */
export const VIDEO_COLORS = "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709";

/** For a PNG: FFmpeg writes a named curve and primaries into it as notes, which some programs follow and others don't. */
export const UNNAMED = "setparams=color_primaries=unknown:color_trc=unknown";
// Names "auto" because the options of a whole graph (`sws_flags`) count for every scaler that names nothing itself.
const CONVERT = "scale=in_color_matrix=auto:out_color_matrix=bt709:out_range=tv";

/** RGB in, the video's colours out. For what FFmpeg before 7 draws itself: it knows only Rec. 601. */
export const fromRgb = (format: string) => [CONVERT, `format=${format}`, VIDEO_COLORS];

/** A photo or logo, in the video's colours. A JPEG is in Rec. 601 and full range, a PNG in RGB. Either is converted once and then repeated. */
export const STILL_COLORS = fromRgb("yuv444p|yuva444p");

const PAIRED = /^(?:nv(\d)\d|p([024])(1[026]))/;

/**
 * A picture's layout with each colour in a plane of its own, if the two come in pairs: a capture card's file, or any
 * recording that a graphics chip decoded (`chip`). Before FFmpeg 7, a scaler that is asked for a matrix and changes
 * neither size nor layout loses them, and the picture turns green.
 */
export function unpairedLayout(pixFmt = "yuv420p", chip = false): string | undefined {
  const [, eight, wide, bits] = PAIRED.exec(pixFmt) ?? [];
  if (wide) return `yuv4${{ 0: "20", 2: "22", 4: "44" }[wide]}p${bits}le`;
  if (eight) return pixFmt === "nv12" || pixFmt === "nv21" ? "yuv420p" : pixFmt === "nv16" ? "yuv422p" : pixFmt.startsWith("nv20") ? "yuv422p10le" : "yuv444p";
  return chip ? pixFmt.replace("yuvj", "yuv") : undefined;
}

/**
 * Filters that bring a recording into the video's colours, by what the file that is read says of itself. Empty when it is in them.
 * A preview copy that names no matrix is read by its recording's size (`unnamedMatrix`). `unpaired`: see `unpairedLayout`.
 * `shown`: the picture's size by the time this is done to it, if it isn't its own any more.
 */
export function recordingColors(read: ProbeResult | undefined, recording?: { width?: number; height?: number }, unpaired?: string, shown?: { width: number; height: number }): string[] {
  const { range, matrix } = read?.color ?? {};
  if (!read || (!range && !matrix)) return [];
  // FFmpeg takes a file that names no matrix for Rec. 601, whatever its size.
  const other = matrix === "unknown" ? unnamedMatrix(read, recording) === "bt601" : !!matrix;
  const named = matrix === "unknown" ? [`setparams=range=${range ? "pc" : "tv"}:colorspace=${other ? "smpte170m" : "bt709"}`] : [];
  // FFmpeg can put its own conversion before `setparams`. A scaler that changes nothing holds the place.
  // Colours stored packed together are taken apart there, so it does that exactly.
  if (!range && !other) return [...named, "scale=iw:ih:flags=bicubic+accurate_rnd+full_chroma_int", ...(unpaired ? [`format=${unpaired}`] : [])];
  // From one matrix to another, FFmpeg's quicker way darkens greys by two levels. The exact one takes four times as long, which is nothing for a small picture.
  const { width, height } = shown ?? read;
  const exact = other && width * height < 1280 * 720 ? ":flags=bicubic+accurate_rnd+full_chroma_int" : "";
  // In its own format: FFmpeg's way straight to one with alpha is several times slower and less exact. A WebM doesn't name its alpha there.
  const layout = unpaired ?? (read.pixFmt ?? "yuv420p").replace("yuvj", "yuv").replace(/^yuv(?=4)/, read.hasAlpha ? "yuva" : "yuv");
  return [...named, CONVERT + exact, `format=${layout}`, "setparams=range=tv:colorspace=bt709"];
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
