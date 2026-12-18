/**
 * Reading the text on screen: PaddleOCR's PP-OCRv3 mobile text finder and its PP-OCRv5 English line reader (Apache
 * 2.0), through ONNX Runtime in the audio helper (audioWorker.ts), which already keeps models loaded between
 * requests. On a 4K screen recording read at 1920 wide (2026-11-13, M-series CPU, eight threads), finding the lines
 * of a frame took about 0.11 s and reading 90-150 of them 1.1-1.6 s; the PP-OCRv5 server finder found the same lines
 * fifteen times slower. A line whose pixels are still those it was read from is not read again.
 */
import { readFile } from "node:fs/promises";
import { iou } from "./faceModel.js";
import { InferenceCrew, type Values } from "./inferenceCrew.js";
import type { PinnedModel } from "./localModel.js";
import { loadRuntime, runtimePath, sharedSessionOptions, withInference, type Sessions } from "./uhm.js";

const REVISION = "https://huggingface.co/monkt/paddleocr-onnx/resolve/7b02d0a30a07ba2b92ad1ff5a8941ae2c633de65";
/** The models that read screen text, pinned by revision, size and checksum. */
export const SCREEN_TEXT_MODELS = {
  finder: { name: "ppocr-v3-mobile-det-ee40e800.onnx", url: `${REVISION}/detection/v3/det.onnx`,
    size: 2429873, sha256: "ee40e80071ba3a320d4efda75f3e22047a7d049e9bf7bcaaf9daea23fc21b935" },
  reader: { name: "ppocr-v5-en-mobile-rec-4e16deb2.onnx", url: `${REVISION}/languages/english/rec.onnx`,
    size: 7830888, sha256: "4e16deb22c4da6468bdca539b2cd3c8687825538b67109177c47d359ab994cd7" },
  letters: { name: "ppocr-v5-en-dict-e025a66d.txt", url: `${REVISION}/languages/english/dict.txt`,
    size: 1416, sha256: "e025a66d31f327ba0c232e03f407ae8d105e1e709e7ccb3f408aa778c24e70d6" },
} satisfies Record<string, PinnedModel>;

/** One line of text found on a frame: its words, how sure the reader was (0..1), and its box in the frame's pixels.
 * `at`, when asked for, is where each letter of the text sits across the box, 0 to 1. */
export interface ScreenLine { text: string; confidence: number; box: [number, number, number, number]; at?: number[] }

/** A box around text, in the pixels of the map the finder returned. */
export interface FoundBox { x0: number; y0: number; x1: number; y1: number }

const FIND_ON = 0.3, FIND_MEAN = 0.6, UNCLIP = 1.5;
const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];
const LINE_HEIGHT = 48, REGULAR_WIDTH = 1600, BATCH = 16;

type UnreadLine = { box: ScreenLine["box"]; key: string };

/** Keep long sentences at their natural aspect ratio up to twice the usual width. Read those separately, half
 * as many at a time, so they neither pad short labels nor increase the largest input tensor. */
export function lineBatches(lines: UnreadLine[]) {
  const sorted = lines.map(({ box, key }) => {
    const width = Math.round((box[2] - box[0]) * LINE_HEIGHT / (box[3] - box[1]));
    return { box, key, width: Math.max(8, Math.min(2 * REGULAR_WIDTH, width)) };
  }).sort((a, b) => a.width - b.width);
  const batches: (typeof sorted)[] = [];
  const regular = sorted.filter(l => l.width <= REGULAR_WIDTH), long = sorted.slice(regular.length);
  for (let i = 0; i < regular.length; i += BATCH) batches.push(regular.slice(i, i + BATCH));
  for (let i = 0; i < long.length; i += BATCH / 2) batches.push(long.slice(i, i + BATCH / 2));
  return batches;
}

/**
 * Boxes around the text in the finder's probability map: each connected run of pixels above 0.3 whose mean is at
 * least 0.6, grown by PaddleOCR's unclip ratio so the box takes in the edges of its letters. Screen text runs level,
 * so the boxes stay upright.
 */
export function findBoxes(map: Float32Array, width: number, height: number): FoundBox[] {
  const seen = new Uint8Array(width * height), boxes: FoundBox[] = [], stack: number[] = [];
  for (let i = 0; i < map.length; i++) {
    if (seen[i] || map[i]! <= FIND_ON) continue;
    seen[i] = 1;
    stack.push(i);
    let x0 = width, y0 = height, x1 = 0, y1 = 0, sum = 0, n = 0;
    while (stack.length) {
      const p = stack.pop()!, x = p % width, y = (p - x) / width;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      sum += map[p]!;
      n++;
      const near = [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1, y > 0 ? p - width : -1, y < height - 1 ? p + width : -1];
      for (const q of near) if (q >= 0 && !seen[q] && map[q]! > FIND_ON) { seen[q] = 1; stack.push(q); }
    }
    if (n < 6 || sum / n < FIND_MEAN) continue;
    const w = x1 - x0 + 1, h = y1 - y0 + 1, grow = (w * h * UNCLIP) / (2 * (w + h));
    boxes.push({ x0: Math.max(0, x0 - grow), y0: Math.max(0, y0 - grow), x1: Math.min(width, x1 + 1 + grow), y1: Math.min(height, y1 + 1 + grow) });
  }
  return boxes;
}

/** The letters of a line from the reader's scores: the best class at each step, repeats and blanks (class 0) dropped.
 * `at` is the step each letter was read at, as a share of all the steps. */
export function readLetters(scores: Float32Array, offset: number, steps: number, classes: number, letters: readonly string[]) {
  let text = "", last = 0, sure = 0, kept = 0;
  const at: number[] = [];
  for (let t = 0; t < steps; t++) {
    let best = 0, top = -Infinity;
    for (let c = 0; c < classes; c++) {
      const v = scores[offset + t * classes + c]!;
      if (v > top) { top = v; best = c; }
    }
    if (best !== 0 && best !== last) {
      const letter = letters[best] ?? "";
      text += letter;
      for (let i = 0; i < letter.length; i++) at.push((t + 0.5) / steps);
      sure += top;
      kept++;
    }
    last = best;
  }
  const said = text.trim(), before = text.length - text.trimStart().length;
  return { text: said, confidence: kept ? sure / kept : 0, at: at.slice(before, before + said.length) };
}

/** The reader's classes: blank, the dictionary's letters in order, then a space. */
export function letterClasses(dictionary: string): string[] {
  const lines = dictionary.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return ["", ...lines, " "];
}

/** A line's pixels, reduced to 24 by 6 levels of grey: a line that reads the same pixels as before reads the same words. */
function fingerprint(rgb: Buffer, width: number, box: readonly number[]) {
  const [x0, y0, x1, y1] = box as [number, number, number, number];
  let key = `${x0},${y0},${x1},${y1}:`;
  for (let gy = 0; gy < 6; gy++) for (let gx = 0; gx < 24; gx++) {
    const x = Math.min(x1 - 1, Math.floor(x0 + (gx + 0.5) * (x1 - x0) / 24)), y = Math.min(y1 - 1, Math.floor(y0 + (gy + 0.5) * (y1 - y0) / 6));
    const p = (y * width + x) * 3;
    key += ((rgb[p]! * 3 + rgb[p + 1]! * 6 + rgb[p + 2]!) / 160 | 0).toString(16);
  }
  return key;
}

/** Mean difference in grey between two frames over a box, from every other pixel. */
function boxDifference(a: Buffer, b: Buffer, width: number, box: readonly number[]) {
  const [x0, y0, x1, y1] = box as [number, number, number, number];
  let sum = 0, n = 0;
  for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
    const p = (y * width + x) * 3;
    sum += Math.abs((a[p]! * 3 + a[p + 1]! * 6 + a[p + 2]!) - (b[p]! * 3 + b[p + 1]! * 6 + b[p + 2]!)) / 10;
    n++;
  }
  return n ? sum / n : Infinity;
}

/** What the finder is given: a frame's colours evened out, at sides that are multiples of 32. */
function finderInput(rgb: Buffer, width: number, height: number, fw: number, fh: number): Values {
  const data = new Float32Array(3 * fw * fh);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = (y * width + x) * 3, q = y * fw + x;
    for (let c = 0; c < 3; c++) data[c * fw * fh + q] = (rgb[p + c]! / 255 - MEAN[c]!) / STD[c]!;
  }
  return { data, dims: [1, 3, fh, fw] };
}

/** What the reader is given: a batch's lines at its height, each at its own width in a picture as wide as the widest. */
function readerInput(rgb: Buffer, width: number, height: number, batch: ReturnType<typeof lineBatches>[number]): Values {
  const wide = batch.at(-1)!.width;
  const data = new Float32Array(batch.length * 3 * LINE_HEIGHT * wide);
  batch.forEach(({ box: [x0, y0, x1, y1], width: lw }, k) => {
    const sx = (x1 - x0) / lw, sy = (y1 - y0) / LINE_HEIGHT;
    for (let y = 0; y < LINE_HEIGHT; y++) {
      const fy = Math.max(0, y0 + (y + 0.5) * sy - 0.5), ya = Math.min(height - 1, Math.floor(fy)), yb = Math.min(height - 1, ya + 1), ay = fy - Math.floor(fy);
      for (let x = 0; x < lw; x++) {
        const fx = Math.max(0, x0 + (x + 0.5) * sx - 0.5), xa = Math.min(width - 1, Math.floor(fx)), xb = Math.min(width - 1, xa + 1), ax = fx - Math.floor(fx);
        for (let c = 0; c < 3; c++) {
          const v = (1 - ay) * ((1 - ax) * rgb[(ya * width + xa) * 3 + c]! + ax * rgb[(ya * width + xb) * 3 + c]!)
            + ay * ((1 - ax) * rgb[(yb * width + xa) * 3 + c]! + ax * rgb[(yb * width + xb) * 3 + c]!);
          data[((k * 3 + c) * LINE_HEIGHT + y) * wide + x] = v / 127.5 - 1;
        }
      }
    }
  });
  return { data, dims: [batch.length, 3, LINE_HEIGHT, wide] };
}

/** A line's words, how sure the reader was and where its letters sit: empty until its batch has been read. */
type Reading = Required<Omit<ScreenLine, "box">>;

/**
 * The lines of the frame read last, at each size, each in the box it was read in, and the pixels they were read from. A
 * line in about the same box whose ends haven't moved and whose pixels have hardly changed since is the same line, and
 * its reading stands: compressed video never repeats a line's pixels exactly, so this is what spares a still screen
 * around a moving chart. Held against the frame before instead, a change that comes a little at a time never adds up.
 * A frame of another recording at the same size just doesn't match.
 */
const lastFrames = new Map<string, { rgb: Buffer; lines: Array<{ box: ScreenLine["box"]; read: Reading }> }>();
/** Mean grey difference under which a line's pixels count as unchanged: on a short line, well under what one changed letter makes. */
const SAME_PIXELS = 2.5;
/**
 * How far the end of a line moves, in pixels, before the line is read again. A letter or two typed on a long line are
 * lost in the mean of all of it, but move its end. A mouse pointer resting on it mostly moves that by 3 at most, which
 * is as well: the reader takes a pointer for a letter, and the line would keep that reading. Looking for any small
 * change along the line got 20 more of 124 such lines wrong, and for one in its last letters 6 more (2026-12-15).
 * The same goes for a start that comes out further left: first words a panel was over, or a digit put in front. What
 * is new there lies outside the box the line was read in, so its pixels don't show it.
 */
const END_MOVED = 4;

/** Lines already read, by fingerprint. Kept for the helper's life, newest last. */
const lineMemory = new Map<string, Reading>();
const LINE_MEMORY = 20_000;

/** Threads that read batches side by side, and false once they have failed: then one batch is read at a time. */
let crew: InferenceCrew | false | undefined;

/**
 * Read every frame in `frames` (packed RGB, `width` by `height`, one after another): the lines of text on each, with
 * where their letters sit when `places` asks for it.
 *
 * With `readers` over 1, that many batches are read at once, and lines are found in the frames ahead meanwhile. The
 * reader makes poor use of more cores: on eight threads it took about a third as long as on one, and it is four fifths
 * of the work (28-core M3 Ultra, 2026-12-16). What goes in which batch depends on where the lines are and on their
 * pixels, never on their words, so the batches and every word, confidence and box are the same as one at a time.
 */
export async function runScreenTextWorker(frames: string, width: number, height: number, finder: string, reader: string, dictionary: string,
  sessions?: Sessions, readers = 1, places = false): Promise<ScreenLine[][]> {
  const letters = letterClasses(await readFile(dictionary, "utf8"));
  const all = await readFile(frames);
  const size = width * height * 3, count = Math.floor(all.length / size), sized = `${width}x${height}`;
  const frame = (f: number) => all.subarray(f * size, (f + 1) * size);
  // The finder reads sides that are multiples of 32.
  const fw = Math.max(32, Math.ceil(width / 32) * 32), fh = Math.max(32, Math.ceil(height / 32) * 32);

  async function read(run: (model: string, most: number, input: () => Values) => Promise<Values>, ahead: boolean) {
    const find = async (f: number) => findBoxes((await run(finder, 1, () => finderInput(frame(f), width, height, fw, fh))).data, fw, fh)
      .map(b => [Math.floor(b.x0), Math.floor(b.y0), Math.min(width, Math.ceil(b.x1)), Math.min(height, Math.ceil(b.y1))] as ScreenLine["box"])
      .filter(([x0, y0, x1, y1]) => x1 - x0 > 2 && y1 - y0 > 2);
    // One that fails before its turn to be awaited is heard then.
    const later = <T>(job: Promise<T>) => { job.catch(() => {}); return job; };
    const found = ahead ? Array.from({ length: count }, (_, f) => later(find(f))) : undefined, reading: Promise<void>[] = [];
    const out: Array<Array<{ box: ScreenLine["box"]; read: Reading }>> = [];
    try {
      for (let f = 0; f < count; f++) {
        const rgb = frame(f), boxes = await (found ? found[f]! : find(f));
        const lines: (typeof out)[number] = [];
        const unread: UnreadLine[] = [];
        const before = lastFrames.get(sized), asRead = Buffer.from(before?.rgb ?? rgb);
        for (const box of boxes) {
          const same = before?.lines.find(l => iou(l.box, box) >= 0.7);
          if (same && same.box[0] - box[0] < END_MOVED && Math.abs(same.box[2] - box[2]) < END_MOVED &&
              boxDifference(before!.rgb, rgb, width, same.box) < SAME_PIXELS) {
            lines.push(same);
            continue;
          }
          const [x0, y0, x1, y1] = box;
          for (let y = y0; y < y1; y++) rgb.copy(asRead, (y * width + x0) * 3, (y * width + x0) * 3, (y * width + x1) * 3);
          const key = fingerprint(rgb, width, box);
          const known = lineMemory.get(key);
          if (known) {
            lineMemory.delete(key);
            lineMemory.set(key, known);
            lines.push({ box, read: known });
          } else unread.push({ box, key });
        }
        for (const batch of lineBatches(unread)) {
          const readings = batch.map(({ box, key }) => {
            const read: Reading = { text: "", confidence: 0, at: [] };
            lineMemory.set(key, read);
            if (lineMemory.size > LINE_MEMORY) lineMemory.delete(lineMemory.keys().next().value!);
            lines.push({ box, read });
            return read;
          });
          const done = run(reader, readers, () => readerInput(rgb, width, height, batch)).then(({ data, dims: [, steps, classes] }) =>
            readings.forEach((read, k) => {
              const found = readLetters(data, k * steps! * classes!, steps!, classes!, letters);
              // The steps run over the widest line of the batch, which the others are padded to.
              Object.assign(read, found, { at: found.at.map(share => Math.min(1, share * batch.at(-1)!.width / batch[k]!.width)) });
            }));
          if (ahead) reading.push(later(done));
          else await done;
        }
        out.push(lines);
        lastFrames.set(sized, { rgb: asRead, lines });
      }
      await Promise.all(reading);
    } catch (error) {
      // What was still to be read never will be, and must not pass for known.
      lineMemory.clear();
      lastFrames.clear();
      throw error;
    }
    return out.map(lines => lines.map(({ box, read: { text, confidence, at } }): ScreenLine => ({ text, confidence, box, ...(places ? { at } : {}) })));
  }

  // The threads keep their memory for the helper's life, so once they are there one of them reads a batch at a time as
  // well: this thread's own models came to 0.9 GB more, just when memory was short.
  if (crew || crew === undefined && readers > 1) {
    for (const model of [finder, reader]) await sessions?.drop(`cpu:${model}`);
    const threads: InferenceCrew = crew ||= new InferenceCrew(runtimePath(), sharedSessionOptions());
    try {
      const lines = await read((model, most, input) => threads.run(model, most, input), readers > 1);
      if (readers > 1) sessions?.tell(`screen text is read ${readers} batches at once on the CPU`);
      return lines;
    } catch (error) {
      crew = false;
      threads.drop();
      sessions?.tell(`screen text is read one batch at a time: ${error instanceof Error ? error.message : error}`);
    }
  }
  const ort = loadRuntime();
  return read((model, _, input) => withInference(ort, model, async session => {
    const { data, dims } = input();
    const answer = (await session.run({ [session.inputNames[0]!]: new ort.Tensor("float32", data, dims) }))[session.outputNames[0]!]!;
    return { data: answer.data as Values["data"], dims: answer.dims };
  }, { sessions }), false);
}
