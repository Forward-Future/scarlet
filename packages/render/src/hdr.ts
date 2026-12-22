/**
 * Picture colour a file declares: HDR, which previews and standard exports convert to SDR, and camera
 * Log, which Scarlet converts to ordinary colour with the camera maker's published curve when it knows it
 * (`logConversion.ts`). The look on top of that is taste, so it stays the model's choice.
 */
import { convertTransfer, hlgToSdr, type SdrLook } from "./hdrConversion.js";
export { IPHONE_STILL_RGB_FILTER, stillLookFilters, type SdrLook } from "./hdrConversion.js";
import { ffmpegFilters } from "./exec.js";

/** HDR transfers: HLG (iPhone, most phones and broadcast) and PQ (HDR10, Dolby Vision's base layer). */
export type HdrTransfer = "hlg" | "pq";

/** What a file says about its picture's colour. Absent fields: the file doesn't say, or says ordinary BT.709. */
export interface PictureColor {
  /** An HDR transfer. Scarlet tone-maps it to BT.709 SDR except in Original quality exports. */
  hdr?: HdrTransfer;
  /** Follow the recording phone's SDR rendering when identified by its camera metadata. */
  sdrLook?: SdrLook;
  /** A camera Log curve the file names, as named ("Apple Log", "S-Log3"). The picture is flat until a look is applied. */
  log?: string;
  /** The camera's colour gamut, when its own metadata names it ("S-Gamut3.Cine"). */
  gamut?: string;
  /** The file's colour tags as ffprobe names them, when they aren't BT.709 or unset. */
  primaries?: string;
  transfer?: string;
  /** Bits per sample, when above 8. */
  bitDepth?: number;
  /** What an ordinary recording's samples stand for, when it isn't what the finished video's do (`storedColors`). */
  range?: "full";
  matrix?: string;
}

interface ColorStream {
  color_range?: string;
  color_space?: string;
  color_primaries?: string;
  color_transfer?: string;
  pix_fmt?: string;
  bits_per_raw_sample?: string;
  tags?: Record<string, string | undefined>;
  side_data_list?: Array<{ side_data_type?: string }>;
}

const PLAIN = new Set(["bt709", "unknown", "unspecified", "reserved", ""]);

/** Camera Log curves by the names their files use, written together or with a hyphen or underscore ("S-Log3", "SLog3"). */
const LOG_NAMES: Array<[RegExp, string]> = [
  [/\bapple[\s_-]?log\b/i, "Apple Log"],
  [/\bs[_-]?log[_-]?3\b/i, "S-Log3"],
  [/\bs[_-]?log[_-]?2\b/i, "S-Log2"],
  [/\bs[_-]?log\b/i, "S-Log"],
  // A separator is needed here: "vlog" alone is also the word for a video blog, as in a downloaded clip's title.
  [/\bv[_-]log\b/i, "V-Log"],
  [/\bc[_-]?log[_-]?3\b/i, "C-Log3"],
  [/\bc[_-]?log[_-]?2\b/i, "C-Log2"],
  [/\bc[_-]?log\b/i, "C-Log"],
  [/\bn[_-]?log\b/i, "N-Log"],
  [/\bf[_-]?log[_-]?2\b/i, "F-Log2"],
  [/\bf[_-]?log\b/i, "F-Log"],
  [/\blog[_-]?c[_-]?4\b/i, "LogC4"],
  [/\blog[_-]?c\b/i, "LogC"],
  [/\bd[_-]?log\b/i, "D-Log"],
  [/\bred[_-]?log(?:3g10|film)?\b/i, "RED Log"],
];

/** Tags that people and download tools write about a video, in any language: a curve named in its title isn't the camera's own. */
const WRITTEN_TAG = /(^|\.)(title|displayname|description|information|synopsis|comment|keywords|(album_)?artist|author|composer|album|show|episode_id|network|genre|lyrics|copyright|purl)(-[a-z]{3})?$/i;

/** The camera Log curve a text names, as Scarlet names it ("S-Log3"), or undefined. */
export function logName(texts: string[]): string | undefined {
  for (const text of texts) for (const [pattern, name] of LOG_NAMES) if (pattern.test(text)) return name;
  return undefined;
}

/**
 * The colour a video stream declares, from its ffprobe tags. `undefined` for a picture with nothing to report: BT.709
 * or untagged, 8-bit, no Log. HDR comes only from the transfer tag (HLG `arib-std-b67`, PQ `smpte2084`); Log from the
 * transfer (`log100`, `log316`) or a camera's name for its curve in the stream's or the file's metadata, where ffprobe
 * shows it. A camera that writes its curve only in a sidecar or its own XML box isn't seen.
 */
export function pictureColorOf(stream: ColorStream | undefined, formatTags?: Record<string, string | undefined>): PictureColor | undefined {
  if (!stream) return undefined;
  const transfer = stream.color_transfer ?? "";
  const primaries = stream.color_primaries ?? "";
  const hdr: HdrTransfer | undefined = transfer === "arib-std-b67" ? "hlg" : transfer === "smpte2084" ? "pq" : undefined;
  const tagText = [stream.tags, formatTags].flatMap(tags => Object.entries(tags ?? {}).filter(([k]) => !WRITTEN_TAG.test(k)).map(([k, v]) => `${k} ${v ?? ""}`));
  // FFmpeg 8 names Panasonic's curve as a transfer ("vlog"); its generic log curves are "log100" and "log316".
  const log = (transfer === "vlog" ? "V-Log" : logName([transfer, ...tagText])) ?? (/^log(100|316)$/.test(transfer) ? `Log (${transfer})` : undefined);
  const bits = Number(stream.bits_per_raw_sample) || Number(/p(\d{2})(?:le|be)$/.exec(stream.pix_fmt ?? "")?.[1]) || 8;
  const tags = { ...stream.tags, ...formatTags };
  const phone = hdr === "hlg" && (/^iphone\b/i.test(tags["com.apple.quicktime.model"]?.trim() ?? "")
    ? "iphone" : fromSamsung(tags) ? "samsung" : undefined);
  const color: PictureColor = {
    ...(hdr && { hdr }),
    ...(phone && { sdrLook: phone }),
    ...(log && { log }),
    ...(!PLAIN.has(primaries) && { primaries }),
    ...(!PLAIN.has(transfer) && { transfer }),
    ...(bits > 8 && { bitDepth: bits }),
  };
  return Object.keys(color).length ? color : undefined;
}

/** Every YUV layout FFmpeg has, packed ones included, and no RGB, grey or palette one. */
export const YUV_PIX_FMTS = /^(a?[yuv]{3}|nv\d|p[024]1|y21|xv\d|v30x)/;

/** What a recording's samples stand for where it isn't what the video's do: full range, and another matrix ("unknown" when the file names none). */
export function storedColors(stream: ColorStream | undefined): { range?: "full"; matrix?: string } {
  if (!stream?.pix_fmt || !YUV_PIX_FMTS.test(stream.pix_fmt) || stream.color_space === "gbr") return {};
  const matrix = !stream.color_space || /^(unspecified|reserved)$/.test(stream.color_space) ? "unknown" : stream.color_space;
  return {
    ...((stream.color_range === "pc" || stream.pix_fmt.startsWith("yuvj")) && { range: "full" as const }),
    ...(matrix !== "bt709" && { matrix }),
  };
}

/**
 * Whether a file's metadata says a Samsung phone recorded it: its camera writes keys of its own ("com.samsung.android.
 * utc_offset"), and an Android phone may name its maker ("com.android.manufacturer"). A copy another app re-encoded
 * usually keeps neither.
 */
function fromSamsung(tags: Record<string, string | undefined>) {
  return Object.entries(tags).some(([key, value]) =>
    /^com\.samsung\.android\./i.test(key) || (/^com\.android\.manufacturer$/i.test(key) && value?.trim().toLowerCase() === "samsung"));
}

/** Only invalidate cached pictures for the transfer whose conversion changed. */
export function toneMapRevision(hdr: HdrTransfer): number {
  return hdr === "hlg" ? 6 : 2;
}

/**
 * Filters that turn an HDR picture into BT.709 SDR for a normal screen: to linear light, onto BT.709 primaries,
 * tone-mapping, then BT.709's curve in limited-range 4:2:0. PQ reads with SDR's 100-nit white at 1.0 and Möbius keeps the
 * picture's middle as it is while rolling the highlights into range. HLG follows BT.2408, or the phone that recorded it
 * (`PictureColor.sdrLook`, `hlgToSdr`).
 * zimg (`zscale`) does the colour maths on the CPU. The bundled builds have no GPU tone-mapper (no libplacebo, and no
 * VideoToolbox or CUDA one), so hardware decoding still runs first where it is in use and hands the frames over. A
 * build without zscale uses a generated 3D LUT for the same transfer, gamut and highlight conversion.
 */
export async function toneMapFilters(hdr: HdrTransfer | undefined, ffmpegPath?: string, look?: SdrLook): Promise<string[]> {
  if (!hdr) return [];
  return toneMapChain(hdr, await canZscale(ffmpegPath), look);
}

/** `toneMapFilters` once it is known whether this build has zscale and tonemap. */
export function toneMapChain(hdr: HdrTransfer | undefined, zscale: boolean, look?: SdrLook): string[] {
  if (!hdr) return [];
  if (!zscale || (hdr === "hlg" && look === "iphone")) return convertTransfer(hdr, "sdr", false, look);
  const hlg = hdr === "hlg" && hlgToSdr(look);
  return [
    // Light and primaries in one step. In a step of their own the primaries give the same picture, and a 4K one takes half as long again.
    `zscale=tin=${hlg ? "arib-std-b67" : "smpte2084"}:pin=bt2020:min=bt2020nc:t=linear:p=bt709:npl=${hlg ? hlg.white : 100}`,
    "format=gbrpf32le",
    !hlg ? "tonemap=tonemap=mobius:desat=0"
      : `tonemap=tonemap=${hlg.knee === undefined ? "hable" : `mobius:param=${hlg.knee}`}:desat=0:peak=${hlg.peak.toFixed(4)}`,
    "zscale=t=bt709:m=bt709:r=tv",
    "format=yuv420p",
  ];
}

/** Whether this ffmpeg has zimg's `zscale` and `tonemap`. A build that can't be asked counts as having them. */
export async function canZscale(ffmpegPath?: string): Promise<boolean> {
  try {
    const filters = await ffmpegFilters(ffmpegPath);
    return filters.size === 0 || (filters.has("zscale") && filters.has("tonemap"));
  } catch { return true; }
}
