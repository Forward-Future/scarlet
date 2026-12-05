import { once } from "node:events";
import { Readable } from "node:stream";
import { createDeflate, createInflate, crc32 } from "node:zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The most bytes of compressed picture one IDAT chunk holds in a joined picture. */
const IDAT_BYTES = 8 * 1024 * 1024;

interface PngParts { width: number; height: number; channels: 3 | 4; idat: Buffer[] }

/** The size, layout and compressed rows of a PNG Chrome wrote: 8-bit RGB or RGBA, not interlaced. */
function pngParts(png: Buffer): PngParts {
  if (png.length < 33 || !png.subarray(0, 8).equals(SIGNATURE)) throw new Error("Not a PNG picture.");
  let header: Omit<PngParts, "idat"> | undefined;
  const idat: Buffer[] = [];
  for (let offset = 8; offset + 12 <= png.length;) {
    const length = png.readUInt32BE(offset), type = png.toString("latin1", offset + 4, offset + 8), start = offset + 8;
    if (start + length + 4 > png.length) throw new Error("A PNG picture ends early.");
    if (type === "IHDR") {
      const bitDepth = png[start + 8], colorType = png[start + 9], interlace = png[start + 12];
      if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
        throw new Error(`Can't join a PNG picture of bit depth ${bitDepth}, colour type ${colorType}${interlace ? ", interlaced" : ""}.`);
      }
      header = { width: png.readUInt32BE(start), height: png.readUInt32BE(start + 4), channels: colorType === 6 ? 4 : 3 };
    } else if (type === "IDAT") idat.push(png.subarray(start, start + length));
    else if (type === "IEND") break;
    offset = start + length + 4;
  }
  if (!header || !idat.length) throw new Error("A PNG picture has no pixels.");
  return { ...header, idat };
}

/** Each row of a PNG's pixels as stored: its filter byte, then its filtered bytes. */
async function* storedRows(parts: PngParts): AsyncGenerator<Buffer> {
  const rowBytes = 1 + parts.width * parts.channels;
  let carry = Buffer.alloc(0), rows = 0;
  for await (const chunk of Readable.from(parts.idat).pipe(createInflate()) as AsyncIterable<Buffer>) {
    const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    let at = 0;
    for (; at + rowBytes <= data.length && rows < parts.height; at += rowBytes, rows++) yield data.subarray(at, at + rowBytes);
    carry = Buffer.from(data.subarray(at));
  }
  if (rows < parts.height) throw new Error("A PNG picture has fewer rows than it says.");
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** One row's pixels from its stored bytes, `prior` being the row above's pixels (zeros for the first). */
function unfilter(row: Buffer, prior: Uint8Array, channels: number, out: Uint8Array): void {
  const filter = row[0]!;
  if (filter > 4) throw new Error(`A PNG picture has an unknown row filter ${filter}.`);
  for (let i = 0; i < out.length; i++) {
    const x = row[i + 1]!, left = i >= channels ? out[i - channels]! : 0, up = prior[i]!;
    out[i] = (filter === 0 ? x
      : filter === 1 ? x + left
      : filter === 2 ? x + up
      : filter === 3 ? x + ((left + up) >> 1)
      : x + paeth(left, up, i >= channels ? prior[i - channels]! : 0)) & 0xff;
  }
}

/**
 * The rows of one piece, stored for the joined picture. The rows keep Chrome's own filters, which read the row above:
 * only a piece's first row read zeros above it, so it is stored again without reading above. A piece without alpha
 * in a picture with it gets opaque alpha, each of its rows stored against the row above it.
 */
async function* joinedRows(parts: PngParts, channels: 3 | 4): AsyncGenerator<Buffer> {
  const width = parts.width, same = parts.channels === channels;
  let first = true;
  let prior = new Uint8Array(width * parts.channels), pixels = new Uint8Array(width * parts.channels);
  let widened = new Uint8Array(width * channels), above = new Uint8Array(width * channels);
  for await (const row of storedRows(parts)) {
    if (same && !first) { yield row; continue; }
    if (same) {
      // Sub and None read nothing above; Up over zeros is None and Paeth over zeros is Sub, byte for byte.
      const filter = row[0];
      if (filter === 0 || filter === 1) yield row;
      else if (filter === 2 || filter === 4) yield Buffer.concat([Buffer.of(filter === 2 ? 0 : 1), row.subarray(1)]);
      else { unfilter(row, prior, parts.channels, pixels); yield Buffer.concat([Buffer.of(0), pixels]); }
      first = false;
      continue;
    }
    unfilter(row, prior, parts.channels, pixels);
    for (let x = 0; x < width; x++) {
      widened[x * 4] = pixels[x * 3]!; widened[x * 4 + 1] = pixels[x * 3 + 1]!; widened[x * 4 + 2] = pixels[x * 3 + 2]!; widened[x * 4 + 3] = 255;
    }
    const stored = Buffer.alloc(1 + widened.length);
    if (first) stored.set(widened, 1);
    else { stored[0] = 2; for (let i = 0; i < widened.length; i++) stored[i + 1] = (widened[i]! - above[i]!) & 0xff; }
    yield stored;
    first = false;
    [prior, pixels] = [pixels, prior];
    [above, widened] = [widened, above];
  }
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(data, crc32(head.subarray(4))), 0);
  return Buffer.concat([head, data, tail]);
}

/**
 * Join PNG pictures of the same width, top to bottom, into one, without holding all of its pixels at once: Chrome
 * draws a page taller than its GPU's largest texture as the top of the page over again, so a tall page is taken in
 * pieces and joined here.
 */
export async function stackPngs(pngs: Buffer[]): Promise<Buffer> {
  const pieces = pngs.map(pngParts);
  if (!pieces.length) throw new Error("No pictures to join.");
  const width = pieces[0]!.width;
  if (pieces.some(p => p.width !== width)) throw new Error("Pictures of different widths can't be joined.");
  const channels: 3 | 4 = pieces.some(p => p.channels === 4) ? 4 : 3;
  const height = pieces.reduce((sum, p) => sum + p.height, 0);
  // Level 3 is about Chrome's own size for a page's picture, in a third of the default level's time.
  const deflate = createDeflate({ level: 3 });
  const compressed: Buffer[] = [];
  const collected = (async () => { for await (const part of deflate as AsyncIterable<Buffer>) compressed.push(part); })();
  // Awaited below; a failure meanwhile waits for that rather than counting as unhandled.
  collected.catch(() => undefined);
  try {
    for (const piece of pieces) {
      for await (const row of joinedRows(piece, channels)) if (!deflate.write(row)) await once(deflate, "drain");
    }
    deflate.end();
    await collected;
  } catch (error) {
    deflate.destroy();
    await collected.catch(() => undefined);
    throw error;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = channels === 4 ? 6 : 2;
  const data = Buffer.concat(compressed);
  const idat: Buffer[] = [];
  for (let at = 0; at < data.length; at += IDAT_BYTES) idat.push(chunk("IDAT", data.subarray(at, at + IDAT_BYTES)));
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), ...idat, chunk("IEND", Buffer.alloc(0))]);
}
