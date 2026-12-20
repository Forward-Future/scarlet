/** PNG framing shared by page captures, embedded metadata and motion graphics. */
import { setImmediate as turn } from "node:timers/promises";
import { promisify } from "node:util";
import { crc32, inflate, inflateSync } from "node:zlib";

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Views of each complete chunk, including the original bytes for lossless metadata edits. */
export function* pngChunks(png: Buffer) {
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error("Not a PNG picture.");
  for (let at = 8; at + 12 <= png.length;) {
    const end = at + 12 + png.readUInt32BE(at);
    if (end > png.length) throw new Error("A PNG picture ends early.");
    yield { type: png.toString("ascii", at + 4, at + 8), data: png.subarray(at + 8, end - 4), bytes: png.subarray(at, end) };
    at = end;
  }
}

export function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

/** Leave image data compressed so a tall capture can stream its rows a piece at a time. */
export function pngImage(png: Buffer) {
  if (png.length < 33) throw new Error("Not a PNG picture.");
  let header: Buffer | undefined;
  let hasTrns = false;
  const idat: Buffer[] = [];
  for (const { type, data } of pngChunks(png)) {
    if (type === "IHDR") {
      if (data.length < 13) throw new Error("A PNG picture ends early.");
      header = data;
    } else if (type === "tRNS") hasTrns = true;
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
  }
  if (!header) throw new Error("A PNG picture has no pixels.");
  return {
    width: header.readUInt32BE(0), height: header.readUInt32BE(4),
    bitDepth: header[8]!, colorType: header[9]!, interlace: header[12]!, hasTrns, idat,
  };
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Decode a stored row (filter byte followed by pixels) against the previous row, or zeros for the first. */
export function unfilterRow(row: Buffer, prior: Uint8Array, channels: 3 | 4, out: Uint8Array): void {
  const filter = row[0]!;
  if (filter === 0) {
    out.set(row.subarray(1));
  } else if (filter === 1) {
    for (let i = 0; i < out.length; i++) out[i] = (row[i + 1]! + (i >= channels ? out[i - channels]! : 0)) & 0xff;
  } else if (filter === 2) {
    for (let i = 0; i < out.length; i++) out[i] = (row[i + 1]! + prior[i]!) & 0xff;
  } else if (filter === 3 || filter === 4) {
    for (let i = 0; i < out.length; i++) {
      const left = i >= channels ? out[i - channels]! : 0, up = prior[i]!;
      const predicted = filter === 3 ? (left + up) >> 1 : paeth(left, up, i >= channels ? prior[i - channels]! : 0);
      out[i] = (row[i + 1]! + predicted) & 0xff;
    }
  } else {
    throw new Error(`A PNG picture has an unknown row filter ${filter}.`);
  }
}

/** Only discard a graphic's alpha channel when every pixel is known to be opaque. */
export function pngIsFullyOpaque(png: Buffer): boolean {
  try {
    const { width, height, bitDepth, colorType, interlace, hasTrns, idat } = pngImage(png);
    if (!width || !height) return false;
    if (colorType === 0 || colorType === 2) return !hasTrns;
    if (colorType !== 6 || bitDepth !== 8 || interlace !== 0 || !idat.length) return false;
    const raw = inflateSync(Buffer.concat(idat));
    const stride = width * 4;
    if (raw.length < height * (stride + 1)) return false;
    let prev = new Uint8Array(stride), curr = new Uint8Array(stride);
    for (let y = 0; y < height; y++) {
      const start = y * (stride + 1);
      unfilterRow(raw.subarray(start, start + stride + 1), prev, 4, curr);
      for (let i = 3; i < stride; i += 4) if (curr[i] !== 255) return false;
      [prev, curr] = [curr, prev];
    }
    return true;
  } catch {
    return false;
  }
}

/** Whether a whole picture is one plain colour, give or take what a soft gradient or its compression makes of it. */
export function pngIsPlain(png: Buffer): boolean {
  const { width, height, bitDepth, colorType, interlace, idat } = pngImage(png);
  const channels = colorType === 6 ? 4 : 3;
  if ((colorType !== 2 && colorType !== 6) || bitDepth !== 8 || interlace !== 0) return false;
  const raw = inflateSync(Buffer.concat(idat)), stride = width * channels;
  let prev = new Uint8Array(stride), curr = new Uint8Array(stride);
  const low = [255, 255, 255], high = [0, 0, 0];
  for (let y = 0; y < height; y++) {
    unfilterRow(raw.subarray(y * (stride + 1), (y + 1) * (stride + 1)), prev, channels, curr);
    for (let i = 0; i < stride; i++) {
      const c = i % channels;
      if (c === 3) continue;
      if (curr[i]! < low[c]!) low[c] = curr[i]!;
      if (curr[i]! > high[c]!) high[c] = curr[i]!;
      if (high[c]! - low[c]! > 3) return false;
    }
    [prev, curr] = [curr, prev];
  }
  return true;
}

/**
 * Whether two pictures look the same: for each of `limits`, no more than `share` of the pixels have a colour, as bright
 * as its alpha shows it, more than `levels` of 255 apart. Reads a 4K picture a few rows at a time, so nothing else waits
 * for the whole of it.
 */
export async function pngsLookAlike(a: Buffer, b: Buffer, limits: ReadonlyArray<readonly [levels: number, share: number]>): Promise<boolean> {
  if (a.equals(b)) return true;
  const [one, two] = [pngImage(a), pngImage(b)];
  const { width, height, colorType } = one;
  if (width !== two.width || height !== two.height || colorType !== two.colorType || (colorType !== 2 && colorType !== 6) ||
      [one, two].some(p => p.bitDepth !== 8 || p.interlace || p.hasTrns)) return false;
  const channels = colorType === 6 ? 4 : 3, stride = width * channels;
  const pictures = await Promise.all([one, two].map(async ({ idat }) => {
    const rows = await promisify(inflate)(Buffer.concat(idat));
    if (rows.length < height * (stride + 1)) throw new Error("A PNG picture ends early.");
    return { rows, prior: new Uint8Array(stride), row: new Uint8Array(stride) };
  }));
  const [p, q] = pictures as [typeof pictures[0], typeof pictures[0]];
  const left = limits.map(([levels, share]) => ({ levels: levels * 255, pixels: Math.floor(width * height * share) }));
  const least = Math.min(...left.map(limit => limit.levels));
  for (let y = 0; y < height; y++) {
    if (y % 64 === 63) await turn();
    for (const picture of pictures) {
      [picture.prior, picture.row] = [picture.row, picture.prior];
      unfilterRow(picture.rows.subarray(y * (stride + 1), (y + 1) * (stride + 1)), picture.prior, channels, picture.row);
    }
    for (let i = 0; i < stride; i += channels) {
      const s = channels === 4 ? p.row[i + 3]! : 255, t = channels === 4 ? q.row[i + 3]! : 255;
      let apart = Math.abs(s - t) * 255;
      for (let c = i; c < i + 3; c++) apart = Math.max(apart, Math.abs(p.row[c]! * s - q.row[c]! * t));
      if (apart > least) for (const limit of left) if (apart > limit.levels && limit.pixels-- <= 0) return false;
    }
  }
  return true;
}
