/**
 * The text in one picture, such as a page capture or a crop of a recording: each line, its box and where its letters
 * sit. It is read with the reader that follows a recording's screen (screenText.ts), so a page is measured the same way
 * whether he scrolls it or a graphic shows it.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { probeMedia, removeTemporary, resolveFfmpeg, runCapture } from "@scarlet/render";
import type { TimelineTextLine } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { badRequest } from "../errors.js";
import { audioWorker } from "../transcribe/audioWorker.js";
import type { ScreenLine } from "../transcribe/screenTextModel.js";
import { MIN_CONFIDENCE, sameLine, screenTextModels } from "./screenText.js";

/** A line of text in a picture: its box as fractions of the picture (left, top, right, bottom), and where each letter sits across that box, 0 to 1. */
export interface StillLine { text: string; box: [number, number, number, number]; at: number[] }
export interface StillText { width: number; height: number; lines: StillLine[] }

/** A picture is read at most this wide: a wide one as a recording's screen is, a tall page captured at a phone's or a
 * column's width with its words still large. */
const WIDE = 1920, TALL = 1280;
/** A tall page is read a piece at a time. Each piece shows again more than a line of the one above, so no line is only ever seen cut. */
const PIECE = 1088, AGAIN = 160;
const KEPT = 40;
const DECODED_TOGETHER = 4;

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/** The size a picture is read at and the top of each piece of it. */
export function stillPieces(width: number, height: number) {
  const across = even(Math.min(width, width >= height ? WIDE : TALL)), down = even(height * across / width), tall = Math.min(down, PIECE);
  const tops: number[] = [];
  for (let top = 0; ; top += PIECE - AGAIN) {
    if (top + tall >= down) { tops.push(down - tall); break; }
    tops.push(top);
  }
  return { width: across, height: down, tall, tops };
}

/** The lines of all the pieces, as fractions of the picture, each once: of a line two pieces show, the one read whole. */
export function joinPieces(pieces: ReadonlyArray<{ top: number; lines: readonly ScreenLine[] }>, width: number, height: number): StillLine[] {
  const lines: Array<StillLine & { confidence: number }> = [];
  for (const { top, lines: found } of pieces) for (const line of found) {
    if (line.confidence < MIN_CONFIDENCE || !/[\p{L}\p{N}]/u.test(line.text)) continue;
    const [x0, y0, x1, y1] = line.box;
    const read = { text: line.text, confidence: line.confidence, at: line.at ?? [],
      box: [x0 / width, (top + y0) / height, x1 / width, (top + y1) / height] as StillLine["box"] };
    const known = lines.findIndex(other => sameLine(other, read));
    if (known < 0) lines.push(read);
    else if (read.box[3] - read.box[1] > lines[known]!.box[3] - lines[known]!.box[1]) lines[known] = read;
  }
  return lines.sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]).map(({ confidence: _, ...line }) => line);
}

/** Fewer letters than this are a name or a label, not text to read. */
const LEAST_LETTERS = 12;

/** How tall most of the text in a picture is, in percent of the picture's height: half its letters are in lines no taller. */
export function textTall(lines: ReadonlyArray<Pick<StillLine, "text" | "box">>): number | undefined {
  const sized = lines.map(({ text, box }) => ({ tall: box[3] - box[1], letters: text.match(/[\p{L}\p{N}]/gu)?.length ?? 0 })).sort((a, b) => a.tall - b.tall);
  const all = sized.reduce((sum, line) => sum + line.letters, 0);
  if (all < LEAST_LETTERS) return undefined;
  let read = 0;
  const middle = sized.find(line => (read += line.letters) >= all / 2)!;
  return Math.round(middle.tall * 1000) / 10;
}

/** What a line says in letters and digits alone: how a line read off a frame is told from the words of a page. */
const plain = (text: string) => text.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/**
 * The lines of a graphic's own words that are no taller than `limit` percent on any frame they were read on, smallest
 * first. The words in a picture it shows are left out: small print on a page is the page's.
 */
export function smallWords(frames: ReadonlyArray<ReadonlyArray<Pick<StillLine, "text" | "box">>>, own: Iterable<string>, limit: number, scale = 1): Array<{ text: string; tall: number }> {
  const words = [...own].map(plain).filter(Boolean), tallest = new Map<string, { text: string; tall: number }>();
  for (const { text, box } of frames.flat()) {
    const said = plain(text), tall = Math.round((box[3] - box[1]) * scale * 1000) / 10;
    if (said.length < 3 || !words.some(w => w.includes(said)) || tall <= (tallest.get(said)?.tall ?? 0)) continue;
    tallest.set(said, { text, tall });
  }
  return [...tallest.values()].filter(line => line.tall <= limit).sort((a, b) => a.tall - b.tall);
}

const kept = new Map<string, StillText>();

const notAPicture = () => badRequest("not_a_picture", "This file isn't a picture Scarlet can read.");

/**
 * Read the text on frames of one video, in order, as fractions of the frame. They go to the reader together, so a page
 * that holds still from one to the next is read once.
 */
export async function framesText(ctx: Ctx, frames: readonly Buffer[], { width, height }: { width: number; height: number }, signal: AbortSignal): Promise<TimelineTextLine[][]> {
  if (!frames.length) return [];
  await mkdir(ctx.paths.tmp, { recursive: true });
  const rgb = join(ctx.paths.tmp, `frames-text-${randomUUID()}.rgb`);
  try {
    const out = await open(rgb, "wx", 0o600);
    try {
      const decode = (frame: Buffer) => runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-v", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-i", "pipe:0",
        "-vf", `scale=${width}:${height}:flags=area,format=rgb24`, "-frames:v", "1", "-f", "rawvideo", "pipe:1"], { signal, stdin: frame });
      // Starting FFmpeg is most of what one frame costs, so a few are decoded together and written in order.
      for (let i = 0; i < frames.length; i += DECODED_TOGETHER) {
        for (const read of await Promise.allSettled(frames.slice(i, i + DECODED_TOGETHER).map(decode))) {
          if (read.status === "rejected") throw read.reason;
          const { stdout } = read.value;
          if (stdout.length !== width * height * 3) throw new Error("A frame of the edit couldn't be read.");
          await out.write(stdout);
        }
      }
    } finally { await out.close(); }
    const [finder, reader, letters] = await screenTextModels(ctx, signal);
    const read = await audioWorker.request<ScreenLine[][]>({ kind: "screenText", frames: rgb, width, height, finder, reader, letters }, { signal });
    return read.map(lines => joinPieces([{ top: 0, lines }], width, height).map(({ text, box }) => ({ text, box })));
  } finally { await removeTemporary(rgb); }
}

/** Read the text in a picture's bytes. What is see-through is read over mid grey. */
export async function stillText(ctx: Ctx, picture: Uint8Array, signal: AbortSignal): Promise<StillText> {
  const key = createHash("sha256").update(picture).digest("hex");
  const known = kept.get(key);
  if (known) return known;
  await mkdir(ctx.paths.tmp, { recursive: true });
  const file = join(ctx.paths.tmp, `still-text-${randomUUID()}`), frames = `${file}.rgb`;
  try {
    await writeFile(file, picture, { flag: "wx", mode: 0o600 });
    const probed = await probeMedia(file, { signal }).catch((error: unknown) => { if (signal.aborted) throw error; return undefined; });
    if (!probed?.width || !probed.height) throw notAPicture();
    const { width, height, tall, tops } = stillPieces(probed.width, probed.height);
    const row = width * 3;
    const { stdout } = await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-v", "error", "-i", file, "-filter_complex",
      `[0:v]scale=${width}:${height}:flags=area,format=rgba[p];color=c=0x808080:s=${width}x${height}[g];[g][p]overlay=shortest=1:format=rgb,format=rgb24`,
      "-frames:v", "1", "-f", "rawvideo", "pipe:1"], { signal, maxStdout: row * height + 1024 });
    if (stdout.length < row * height) throw notAPicture();
    const out = await open(frames, "wx", 0o600);
    try { for (const top of tops) await out.write(stdout, top * row, tall * row); } finally { await out.close(); }
    const [finder, reader, letters] = await screenTextModels(ctx, signal);
    const read = await audioWorker.request<ScreenLine[][]>({ kind: "screenText", frames, width, height: tall, finder, reader, letters, places: true }, { signal });
    const result: StillText = { width: probed.width, height: probed.height, lines: joinPieces(tops.map((top, i) => ({ top, lines: read[i] ?? [] })), width, height) };
    kept.set(key, result);
    if (kept.size > KEPT) kept.delete(kept.keys().next().value!);
    return result;
  } finally { await Promise.all([removeTemporary(file), removeTemporary(frames)]); }
}
