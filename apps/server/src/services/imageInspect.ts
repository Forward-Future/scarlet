import { inflateSync } from "node:zlib";

export interface InspectedImage {
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  ext: ".png" | ".jpg" | ".webp";
  width: number;
  height: number;
  /** True only when the image genuinely contains transparent or semi-transparent pixels. */
  hasAlpha: boolean;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Upper pixel count for full PNG alpha scan (e.g. up to ~8K). Larger images fall back to header colorType check. */
const MAX_ALPHA_SCAN_PIXELS = 36_000_000;
/** Cap decompressed IDAT bytes to prevent decompression bombs. */
const MAX_DECOMPRESSED_BYTES = 160 * 1024 * 1024;

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Check whether an 8-bit or 16-bit non-interlaced PNG with an alpha channel actually has any pixel with alpha < max.
 * Returns `undefined` when the PNG uses interlacing or exceeds scan limits so the caller can fall back safely.
 */
function scanPngAlpha(
  idat: Buffer,
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  interlace: number,
): boolean | undefined {
  if (interlace !== 0 || (bitDepth !== 8 && bitDepth !== 16)) return undefined;
  const channels = colorType === 6 ? 4 : colorType === 4 ? 2 : 0;
  if (!channels) return false;
  if (width * height > MAX_ALPHA_SCAN_PIXELS) return undefined;
  const bytesPerSample = bitDepth / 8;
  const bpp = channels * bytesPerSample;
  const stride = width * bpp;
  const expected = height * (stride + 1);
  if (expected > MAX_DECOMPRESSED_BYTES) return undefined;
  let raw: Buffer;
  try {
    raw = inflateSync(idat, { maxOutputLength: expected + 1024 });
  } catch {
    return undefined;
  }
  if (raw.length < expected) return undefined;
  const prev = new Uint8Array(stride);
  const curr = new Uint8Array(stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++]!;
    for (let x = 0; x < stride; x++) {
      const val = raw[pos++]!;
      const a = x >= bpp ? curr[x - bpp]! : 0;
      const b = y > 0 ? prev[x]! : 0;
      const c = x >= bpp && y > 0 ? prev[x - bpp]! : 0;
      let recon: number;
      if (filter === 0) recon = val;
      else if (filter === 1) recon = (val + a) & 0xff;
      else if (filter === 2) recon = (val + b) & 0xff;
      else if (filter === 3) recon = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) recon = (val + paeth(a, b, c)) & 0xff;
      else return undefined;
      curr[x] = recon;
    }
    if (bitDepth === 8) {
      for (let x = bpp - 1; x < stride; x += bpp) {
        if (curr[x]! < 255) return true;
      }
    } else {
      for (let x = bpp - 2; x < stride; x += bpp) {
        if (curr[x]! < 255 || curr[x + 1]! < 255) return true;
      }
    }
    prev.set(curr);
  }
  return false;
}

function inspectPng(buf: Buffer): InspectedImage | undefined {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) return undefined;
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let hasTrns = false;
  const idatChunks: Buffer[] = [];
  let idatBytes = 0;

  while (pos + 12 <= buf.length) {
    const length = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("ascii");
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) break;
    if (type === "IHDR" && length >= 13) {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8]!;
      colorType = buf[dataStart + 9]!;
      interlace = buf[dataStart + 12]!;
    } else if (type === "tRNS" && length > 0) {
      // Indexed PNGs list per-palette alpha values; mark transparent if any entry is < 255.
      if (colorType === 3) {
        for (let i = dataStart; i < dataEnd; i++) {
          if (buf[i]! < 255) { hasTrns = true; break; }
        }
      } else {
        hasTrns = true;
      }
    } else if (type === "IDAT") {
      idatBytes += length;
      if (idatBytes <= MAX_DECOMPRESSED_BYTES) idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    pos = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || colorType < 0) return undefined;
  let hasAlpha = hasTrns;
  if (colorType === 6 || colorType === 4) {
    const scanned = idatChunks.length
      ? scanPngAlpha(Buffer.concat(idatChunks), width, height, bitDepth, colorType, interlace)
      : undefined;
    hasAlpha = scanned ?? true;
  }
  return { mimeType: "image/png", ext: ".png", width, height, hasAlpha };
}

function inspectJpeg(buf: Buffer): InspectedImage | undefined {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return undefined;
  let pos = 2;
  while (pos + 4 <= buf.length) {
    if (buf[pos] !== 0xff) break;
    while (pos < buf.length && buf[pos] === 0xff) pos++;
    if (pos >= buf.length) break;
    const marker = buf[pos++]!;
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (pos + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > buf.length) break;
    // Start of Frame markers containing image dimensions.
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (segLen >= 7) {
        const height = buf.readUInt16BE(pos + 3);
        const width = buf.readUInt16BE(pos + 5);
        if (width > 0 && height > 0) {
          return { mimeType: "image/jpeg", ext: ".jpg", width, height, hasAlpha: false };
        }
      }
      break;
    }
    pos += segLen;
  }
  return undefined;
}

export function inspectWebp(buf: Buffer): InspectedImage | undefined {
  if (
    buf.length < 25 ||
    buf.subarray(0, 4).toString("ascii") !== "RIFF" ||
    buf.subarray(8, 12).toString("ascii") !== "WEBP"
  ) return undefined;
  const chunk = buf.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X" && buf.length >= 30) {
    const flags = buf[20]!;
    const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
    const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
    return { mimeType: "image/webp", ext: ".webp", width, height, hasAlpha: Boolean(flags & 0x10) };
  }
  if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    const hasAlpha = Boolean((bits >> 28) & 1);
    return { mimeType: "image/webp", ext: ".webp", width, height, hasAlpha };
  }
  if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    if (width > 0 && height > 0) {
      return { mimeType: "image/webp", ext: ".webp", width, height, hasAlpha: false };
    }
  }
  return undefined;
}

/** Validate PNG, JPEG, or WebP bytes and return dimensions, MIME type, and whether alpha transparency is present. */
export function inspectImageBytes(buf: Buffer): InspectedImage | undefined {
  return inspectPng(buf) ?? inspectJpeg(buf) ?? inspectWebp(buf);
}
