import { mkdtemp, open, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FFMPEG_BASE_ARGS, resolveFfmpeg, runCapture } from "./exec.js";
import { removeTemporary } from "./heldFile.js";

/**
 * A long page captured whole can be 2,160 × 48,000 pixels: 415 MB unpacked, over three times what Chrome keeps of a
 * page's pictures. It then unpacks the whole picture again for every frame it draws. A 16.6 s card showing one paragraph
 * of such a page took 135 s to draw, and 34 s with the same picture handed over in strips, where Chrome unpacks only the
 * strips in view and keeps them (2026-12-15).
 *
 * The strips stand in an SVG of the picture's own size, so a page lays it out, crops it and reads its pixels as before.
 * An SVG left to itself keeps its own shape inside a box of another one and leaves the rest bare: `preserveAspectRatio`
 * lets the box stretch it, as it would the picture.
 */

/** Pictures of more pixels than this are cut into strips. A 4K frame has 8.3 million. */
const MIN_PIXELS = 10_000_000;
const STRIP_HEIGHT = 1024;
/** Each strip runs on under the next, so no gap shows where two meet, however small the picture is drawn. */
const OVERLAP = 64;
/** Chunks that change how a picture's colours or edges are drawn, which the strips would lose. */
const KEEPS_WHOLE = new Set(["tRNS", "iCCP", "gAMA", "cHRM", "cICP"]);

/** The size of a large plain picture, as Scarlet captures a page: PNG, 8-bit RGB, with nothing see-through and no colour profile. */
async function plainPicture(file: string): Promise<{ width: number; height: number } | undefined> {
  const source = await open(file, "r");
  try {
    const head = Buffer.alloc(33);
    await source.read(head, 0, 33, 0);
    if (head.toString("latin1", 0, 8) !== "\x89PNG\r\n\x1a\n" || head.toString("latin1", 12, 16) !== "IHDR") return undefined;
    const width = head.readUInt32BE(16), height = head.readUInt32BE(20);
    // Bit depth, colour type, compression, filter, interlace.
    if (head[24] !== 8 || head[25] !== 2 || head[28] !== 0 || width * height < MIN_PIXELS || height <= STRIP_HEIGHT) return undefined;
    const chunk = Buffer.alloc(8);
    for (let at = 33; ;) {
      if ((await source.read(chunk, 0, 8, at)).bytesRead < 8) return undefined;
      const type = chunk.toString("latin1", 4, 8);
      if (type === "IDAT") return { width, height };
      if (KEEPS_WHOLE.has(type)) return undefined;
      at += 12 + chunk.readUInt32BE(0);
    }
  } finally {
    await source.close();
  }
}

/** `file` as an SVG of strips of the same picture, or undefined for a picture Chrome draws well as it is. */
export async function pictureStrips(file: string, opts: { ffmpegPath?: string; signal?: AbortSignal } = {}): Promise<Buffer | undefined> {
  const size = await plainPicture(file);
  if (!size) return undefined;
  const { width, height } = size;
  const strips = Array.from({ length: Math.ceil(height / STRIP_HEIGHT) }, (_, n) => {
    const top = n * STRIP_HEIGHT;
    return { top, tall: Math.min(STRIP_HEIGHT + OVERLAP, height - top) };
  });
  const work = await mkdtemp(join(tmpdir(), "scarlet-strips-"));
  try {
    const files = strips.map((_, n) => join(work, `${n}.png`));
    await runCapture(resolveFfmpeg(opts.ffmpegPath), [...FFMPEG_BASE_ARGS, "-i", file, "-filter_complex",
      `[0:v]split=${strips.length}${strips.map((_, n) => `[s${n}]`).join("")};` +
        strips.map(({ top, tall }, n) => `[s${n}]crop=${width}:${tall}:0:${top}[o${n}]`).join(";"),
      ...files.flatMap((out, n) => ["-map", `[o${n}]`, "-frames:v", "1", "-pix_fmt", "rgb24", "-compression_level", "1", out])], { signal: opts.signal });
    const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">`];
    for (const [n, { top, tall }] of strips.entries())
      parts.push(`<image y="${top}" width="${width}" height="${tall}" preserveAspectRatio="none" href="data:image/png;base64,${(await readFile(files[n]!)).toString("base64")}"/>`);
    return Buffer.from(`${parts.join("")}</svg>`);
  } finally {
    await removeTemporary(work);
  }
}
