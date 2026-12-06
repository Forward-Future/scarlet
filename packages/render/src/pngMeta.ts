/**
 * Lightweight PNG `tEXt` metadata helpers so Scarlet can carry exact capture typography (`web_capture`) and
 * recording frame provenance (`media_frame` / `{ mediaId, t, area }`) inside PNG assets without altering pixels.
 */

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TEXT_TYPE = Buffer.from("tEXt", "ascii");

export const SCARLET_CAPTURE_META_KEY = "scarlet:capture";
export const SCARLET_MEDIA_META_KEY = "scarlet:media";

/** One visible text block measured in a `web_capture` page, normalized to 0..1 of the saved PNG. */
export interface CaptureTextBlock {
  l: number;
  t: number;
  r: number;
  b: number;
  /** Computed CSS font size in CSS pixels. */
  fs: number;
  chars: number;
  heading?: boolean;
}

/** Typography and layout metadata embedded into PNGs saved by `capturePage` / `web_capture`. */
export interface ScarletCaptureMeta {
  cssWidth: number;
  scale: number;
  headingFontPx?: number;
  bodyFontPx?: number;
  contentWidth?: number;
  scrollWidth?: number;
  blocks?: CaptureTextBlock[];
}

/** Source recording provenance embedded into lossless PNG frames from `/media/:mediaId/frame`. */
export interface ScarletMediaMeta {
  mediaId: string;
  t: number;
  /** Optional crop [left, top, right, bottom] in 0..1 fractions of the full source frame. */
  area?: [number, number, number, number];
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function isPng(buf: Buffer): boolean {
  return buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIG);
}

/** Insert or replace a standard PNG `tEXt` chunk right before `IEND`. Returns `png` unchanged if not a valid PNG. */
export function embedPngText(png: Buffer, keyword: string, value: string): Buffer {
  if (!isPng(png) || !keyword || keyword.length > 79) return png;
  const keyPrefix = Buffer.from(`${keyword}\0`, "latin1");
  const payload = Buffer.concat([keyPrefix, Buffer.from(value, "utf8")]);
  const chunk = Buffer.alloc(12 + payload.length);
  chunk.writeUInt32BE(payload.length, 0);
  TEXT_TYPE.copy(chunk, 4);
  payload.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + payload.length)), 8 + payload.length);

  const parts: Buffer[] = [png.subarray(0, 8)];
  let pos = 8;
  let inserted = false;
  while (pos + 12 <= png.length) {
    const len = png.readUInt32BE(pos);
    const total = 12 + len;
    if (pos + total > png.length) return png;
    const type = png.toString("ascii", pos + 4, pos + 8);
    if (type === "tEXt") {
      const data = png.subarray(pos + 8, pos + 8 + len);
      if (data.length >= keyPrefix.length && data.subarray(0, keyPrefix.length).equals(keyPrefix)) {
        pos += total;
        continue;
      }
    }
    if (type === "IEND") {
      parts.push(chunk);
      inserted = true;
    }
    parts.push(png.subarray(pos, pos + total));
    pos += total;
  }
  if (!inserted) return png;
  return Buffer.concat(parts);
}

/** Read the UTF-8 string stored in a PNG `tEXt` chunk with the given keyword, or undefined if absent. */
export function readPngText(png: Buffer, keyword: string): string | undefined {
  if (!isPng(png) || !keyword) return undefined;
  const keyPrefix = Buffer.from(`${keyword}\0`, "latin1");
  let pos = 8;
  while (pos + 12 <= png.length) {
    const len = png.readUInt32BE(pos);
    const total = 12 + len;
    if (pos + total > png.length) return undefined;
    const type = png.toString("ascii", pos + 4, pos + 8);
    if (type === "tEXt" && len >= keyPrefix.length) {
      const data = png.subarray(pos + 8, pos + 8 + len);
      if (data.subarray(0, keyPrefix.length).equals(keyPrefix)) {
        return data.subarray(keyPrefix.length).toString("utf8");
      }
    }
    if (type === "IEND") break;
    pos += total;
  }
  return undefined;
}

export function embedCaptureMeta(png: Buffer, meta: ScarletCaptureMeta): Buffer {
  return embedPngText(png, SCARLET_CAPTURE_META_KEY, JSON.stringify(meta));
}

export function readCaptureMeta(png: Buffer): ScarletCaptureMeta | undefined {
  const raw = readPngText(png, SCARLET_CAPTURE_META_KEY);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ScarletCaptureMeta>;
    if (!(typeof parsed.cssWidth === "number" && parsed.cssWidth > 0 && typeof parsed.scale === "number" && parsed.scale > 0)) {
      return undefined;
    }
    return parsed as ScarletCaptureMeta;
  } catch {
    return undefined;
  }
}

export function embedMediaMeta(png: Buffer, meta: ScarletMediaMeta): Buffer {
  return embedPngText(png, SCARLET_MEDIA_META_KEY, JSON.stringify(meta));
}

export function readMediaMeta(png: Buffer): ScarletMediaMeta | undefined {
  const raw = readPngText(png, SCARLET_MEDIA_META_KEY);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ScarletMediaMeta>;
    if (!(typeof parsed.mediaId === "string" && parsed.mediaId && typeof parsed.t === "number" && Number.isFinite(parsed.t))) {
      return undefined;
    }
    return parsed as ScarletMediaMeta;
  } catch {
    return undefined;
  }
}
