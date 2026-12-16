/**
 * Lines of text that the edge of a crop goes through. A model picks a crop by looking at the page, and a line sliced in
 * half looks the same to it as one left out: 25 of 72 crops on the cards of three test edits went through one
 * (2026-12-15). What a card shows of each picture is known as it is drawn, so the line is read off the picture itself.
 */
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { fileInDirectoryAsync, resolveFfmpeg, runCapture, type GraphicImageSample } from "@scarlet/render";
import type { Ctx } from "../context.js";
import { errorMessage } from "../util.js";
import { quote } from "./activity.js";
import { stillText, type StillLine } from "./stillText.js";

/** Part of a picture: left, top, right, bottom as fractions of it. */
export type Part = [number, number, number, number];
/** A picture's part that a graphic holds in view, whether each side is a crop's edge (not the video's own, a fade, or the picture's end), and whether each is in plain sight, the picture's end or not. `scale` is video pixels to one of the picture's. */
export interface HeldPart { path: string; width: number; height: number; part: Part; cropped: Sides; seen: Sides; size: number; scale: number }
type Sides = [boolean, boolean, boolean, boolean];

/** A part in view for less than this is on its way in, out or past. */
const HELD_SECONDS = 1;
/** Pictures smaller than this share of the frame are icons and faces, not text to read. */
const LEAST_WIDE = 0.18, LEAST_TALL = 0.05;
const DRAWN = 0.85;

/** Follows which part of each picture a graphic shows, frame by frame, in whatever order its frames are drawn. */
export function heldParts(page: { width: number; height: number }) {
  const frames = new Map<number, Map<string, HeldPart>>();
  return {
    observe(samples: readonly GraphicImageSample[], at: number) {
      const seen = new Map<string, HeldPart>();
      for (const s of samples) {
        if ((s.opacity ?? 1) < DRAWN || s.turned || s.x === undefined || s.y === undefined || !s.naturalWidth || !s.naturalHeight) continue;
        if (s.width < page.width * LEAST_WIDE || s.height < page.height * LEAST_TALL) continue;
        const part: Part = [s.sourceLeft ?? 0, s.sourceTop ?? 0, s.sourceRight ?? 1, s.sourceBottom ?? 1];
        const end = [part[0] <= 0.001, part[1] <= 0.0005, part[2] >= 0.999, part[3] >= 0.9995];
        const frame = [s.x <= 1, s.y <= 1, s.x + s.width >= page.width - 1, s.y + s.height >= page.height - 1];
        const inSight = frame.map(edge => !edge && !s.faded) as Sides;
        if (!inSight.some(Boolean)) continue;
        seen.set(`${s.path}|${part.map(edge => edge.toFixed(4)).join()}`, { path: s.path, width: s.naturalWidth, height: s.naturalHeight, part,
          cropped: inSight.map((sight, i) => sight && !end[i]) as Sides, seen: inSight, size: s.width * s.height, scale: s.height / ((part[3] - part[1]) * s.naturalHeight) });
      }
      frames.set(at, seen);
    },
    /** The parts that stay in view, the largest first. A few `sampled` frames say nothing of the time between them: one seen on two of them stays, and one seen once may be passing by. */
    held(duration: number, sampled = false): HeldPart[] {
      const times = [...frames.keys()].sort((a, b) => a - b), least = sampled ? Math.min(2, times.length) : 1, seconds = sampled ? 0 : Math.min(HELD_SECONDS, duration / 2);
      const parts = new Map<string, { part: HeldPart; seconds: number; frames: number }>();
      for (const [i, at] of times.entries()) for (const [key, part] of frames.get(at)!) {
        const known = parts.get(key) ?? { part, seconds: 0, frames: 0 };
        known.seconds += (times[i + 1] ?? duration) - at;
        known.frames++;
        parts.set(key, known);
      }
      return [...parts.values()].filter(p => p.frames >= least && p.seconds >= seconds).map(p => p.part).sort((a, b) => b.size - a.size);
    },
  };
}

/**
 * How much of a line's letters an edge has to cross. Counted in strokes on the picture itself: the reader's boxes hug
 * their letters (a twentieth of the box is air, as a rule), so an edge just inside one shaves the tall letters' tops,
 * and an edge a little lower shows the next line's as a row of dots. A few tails (g, y) at the foot are let go.
 */
const STROKES = 3, STROKE_SHARE = 0.06;
/** An edge this far outside a box, as a share of it, can still meet its letters. */
const NEAR = 0.1;
export type Strokes = (box: StillLine["box"], y: number) => { at: number; most: number } | undefined;
/** A line of which less than this share is inside the crop's sides stands beside it. */
const WITHIN = 0.4;

export interface CutLine { side: "top" | "bottom"; text: string; /** Where the edge would show the line whole, and where it would leave it out. */ whole: number; without: number }
export interface CutEnds { side: "left" | "right"; text: string; lines: number; /** Where the edge would show them whole. */ whole: number }

/** The lines the edges of `part` go through, of a picture's `lines`. Without the picture's strokes, a line's box stands for its letters. */
export function cutLines(lines: readonly Pick<StillLine, "text" | "box">[], part: Part, cropped: HeldPart["cropped"], strokes?: Strokes): Array<CutLine | CutEnds> {
  const [left, top, right, bottom] = part, found: Array<CutLine | CutEnds> = [];
  const inColumn = ({ box: [l, , r] }: Pick<StillLine, "box">) => Math.min(r, right) - Math.max(l, left) > WITHIN * (r - l);
  const column = lines.filter(inColumn);
  const middle = ({ box: [, t, , b] }: Pick<StillLine, "box">) => (t + b) / 2;
  /** Where an edge clears a line: half way to the next one, so that isn't cut instead, and no further than half a line's height. */
  const above = ({ box: [, t, , b] }: Pick<StillLine, "box">) => (t + Math.max(0, t - (b - t), ...column.filter(l => middle(l) <= t).map(l => l.box[3]))) / 2;
  const below = ({ box: [, t, , b] }: Pick<StillLine, "box">) => (b + Math.min(1, b + (b - t), ...column.filter(l => middle(l) >= b).map(l => l.box[1]))) / 2;
  for (const [i, side, edge] of [[1, "top", top], [3, "bottom", bottom]] as const) {
    if (!cropped[i]) continue;
    // How deep the edge is inside a line's box, as a share of it: of two lines it touches, the one it is deeper in.
    const deep = ({ box: [, t, , b] }: Pick<StillLine, "box">) => Math.min(edge - t, b - edge) / (b - t);
    const through = column.filter(line => {
      const crossed = deep(line) > -NEAR ? strokes?.(line.box, edge) : undefined;
      return crossed ? crossed.at >= Math.max(Math.min(STROKES, crossed.most / 2), crossed.most * STROKE_SHARE) : deep(line) > NEAR;
    }).sort((a, b) => deep(b) - deep(a) || b.text.length - a.text.length)[0];
    if (!through) continue;
    const over = above(through), under = below(through);
    found.push({ side, text: through.text, ...(side === "top" ? { whole: over, without: under } : { whole: under, without: over }) });
  }
  const shown = lines.filter(line => middle(line) > top && middle(line) < bottom);
  for (const [i, side, edge] of [[0, "left", left], [2, "right", right]] as const) {
    if (!cropped[i]) continue;
    // More than a letter is gone, and enough is left to see that the line goes on.
    const cut = shown.filter(({ text, box: [l, , r] }) => {
      const letter = (r - l) / Math.max(1, text.length), gone = side === "left" ? edge - l : r - edge, stays = side === "left" ? r - edge : edge - l;
      return gone > 1.2 * letter && stays > 3 * letter;
    });
    if (cut.length < 2) continue;
    found.push({ side, text: cut[0]!.text, lines: cut.length, whole: side === "left" ? Math.min(...cut.map(c => c.box[0])) : Math.max(...cut.map(c => c.box[2])) });
  }
  return found;
}

/** The rows of a picture from one height of it to another, with a strip past each end so no line is only ever seen cut. */
function rowsAround({ width, height }: { width: number; height: number }, top: number, bottom: number) {
  const past = Math.round(width * PAST);
  return { from: Math.max(0, Math.floor(top * height) - past), to: Math.min(height, Math.ceil(bottom * height) + past) };
}

/** Reads a picture's lines from one height of it to another, both fractions of the whole, as the lines' boxes are. A stretch inside one already read isn't read again: a page's highlights lie on the crop it shows. */
export type LinesBetween = (file: string, size: { width: number; height: number }, top: number, bottom: number) => Promise<StillLine[]>;
export function lineReader(ctx: Ctx, signal: AbortSignal): LinesBetween {
  const read = new Map<string, Array<{ top: number; bottom: number; lines: StillLine[] }>>();
  return async (file, size, top, bottom) => {
    const known = read.get(file)?.find(r => r.top <= top && r.bottom >= bottom);
    if (known) return known.lines;
    const { width, height } = size, { from, to } = rowsAround(size, top, bottom);
    const picture = from === 0 && to === height ? await readFile(file) : (await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-v", "error", "-i", file,
      "-vf", `crop=${width}:${to - from}:0:${from}:exact=1`, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-compression_level", "1", "pipe:1"], { signal, maxStdout: 512 * 1024 * 1024 })).stdout;
    const lines = (await stillText(ctx, picture, signal)).lines.map((line): StillLine => ({ ...line,
      box: [line.box[0], (from + line.box[1] * (to - from)) / height, line.box[2], (from + line.box[3] * (to - from)) / height] }));
    read.set(file, [...read.get(file) ?? [], { top, bottom, lines }]);
    return lines;
  };
}

/** Reading takes about a second a crop: these many of the largest are read, and as many more shown to their own ends have their edges looked at. */
const MOST_PARTS = 4;
/** How far past the crop is read, as a share of the picture's width: more than the tallest headline's line. */
export const PAST = 0.08;
/** A place in a picture as told, fine enough for a page many screens tall. */
export const fraction = (value: number, height: number) => String(Number(value.toFixed(height > 8000 ? 5 : 4)));

/** A strip along an edge is told from this many pixels of the video. */
const LEAST_STRIP = 2;
const SIDES = ["left", "top", "right", "bottom"] as const;

/** What was found on a graphic's pictures. `unread` is why one whose text was to be checked couldn't be read. */
export interface PictureNotes { notes: string[]; unread?: string }

/**
 * Go over a graphic's pictures one at a time, and return why any couldn't be read: one that can't, or running out of
 * time, leaves what is found on the others. A vector drawing is a logo or an icon, not a page, and is left alone.
 */
export async function overPictures<T extends { path: string }>(folder: string, pictures: Iterable<T>, signal: AbortSignal, read: (file: string, picture: T) => Promise<void>): Promise<string | undefined> {
  let unread: string | undefined;
  for (const picture of pictures) {
    const file = await pictureFile(folder, picture.path);
    if (!file || /\.svgz?$/i.test(file)) continue;
    try { await read(file, picture); } catch (error) {
      unread ??= errorMessage(error);
      if (signal.aborted) break;
    }
  }
  return unread;
}

/** The picture in `file`, or its rows `from` to `to`, in grey. Undefined where it isn't as wide as Chrome took it to be. */
async function greyRows(file: string, width: number, from: number, to: number, signal: AbortSignal): Promise<Uint8Array | undefined> {
  const { stdout } = await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-v", "error", "-i", file,
    "-vf", `format=gray,crop=iw:${to - from}:0:${from}`, "-frames:v", "1", "-f", "rawvideo", "pipe:1"], { signal, maxStdout: 512 * 1024 * 1024 });
  return stdout.length === width * (to - from) ? stdout : undefined;
}

/** How far apart the shades of a plain stretch can be, of 255. */
const PLAIN = 24;
/**
 * Whether nothing is printed in part of a picture: it is all one shade, or past the picture's own edge. The upright lines
 * of a table are no print: a highlight ran on from a table's first word over a row of empty cells, and each line between
 * them passed for something it could be on (2026-12-16). A line or a filled cell goes on above and below the part, as far
 * again as it is tall; a letter, an emoji or a blacked-out word doesn't.
 */
export async function plainPart(file: string, { width, height }: { width: number; height: number }, [left, top, right, bottom]: Readonly<Part>, signal: AbortSignal): Promise<boolean> {
  const at = (share: number, size: number) => Math.round(Math.min(1, Math.max(0, share)) * size);
  const x = at(left, width), y = at(top, height), wide = at(right, width) - x, tall = at(bottom, height) - y;
  if (wide < 1 || tall < 1) return true;
  const from = Math.max(0, y - tall), rows = Math.min(height, y + 2 * tall) - from;
  const { stdout: grey } = await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-v", "error", "-i", file,
    "-vf", `crop=${wide}:${rows}:${x}:${from}:exact=1`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"], { signal, maxStdout: 512 * 1024 * 1024 });
  if (grey.length !== wide * rows) return false;
  const shades = (column: number, first: number, last: number) => {
    let low = 255, high = 0;
    for (let row = first; row < last; row++) { const shade = grey[row * wide + column]!; if (shade < low) low = shade; if (shade > high) high = shade; }
    return { low, high };
  };
  const inside = Array.from({ length: wide }, (_, column) => shades(column, y - from, y - from + tall));
  // The ground is what most of its columns are.
  const ground = inside.map(({ low, high }) => (low + high) / 2).sort((a, b) => a - b)[wide >> 1]!;
  return inside.every(({ low, high }, column) => {
    if (high - ground <= PLAIN / 2 && ground - low <= PLAIN / 2) return true;
    if (high - low > PLAIN) return false;
    const { low: lowest, high: highest } = shades(column, 0, rows);
    return highest - lowest <= PLAIN;
  });
}

/** Read the pictures in `folder` where a graphic shows them, and say which lines each crop goes through, where a strip of something else shows along an edge, and where the edge would clear them. With `sampled`, only a few of its frames were seen. */
export async function cutLineNotes(folder: string, parts: readonly HeldPart[], sampled: boolean, signal: AbortSignal, linesBetween: LinesBetween): Promise<PictureNotes> {
  const notes: string[] = [];
  const strips = (file: string, { width, height, part, seen, scale }: HeldPart, grey: Uint8Array, from: number) => {
    for (const [i, deep] of strayStrips(grey, width, [part[0] * width, part[1] * height - from, part[2] * width, part[3] * height - from]).entries()) {
      if (!deep || !seen[i] || deep * scale < LEAST_STRIP) continue;
      // A pixel past it, where the ground is.
      const long = i % 2 ? height : width, clear = part[i]! + (i < 2 ? deep + 1 : -deep - 1) / long;
      notes.push(`${basename(file)} shows a strip of something else, ${Math.round(deep * scale)} px deep, along its ${SIDES[i]} edge: the next thing on the page, or part of its own design. ${i < 2 ? "Started" : "Ended"} at ${fraction(clear, height)} of its ${i % 2 ? "height" : "width"} instead of ${fraction(part[i]!, height)}, it leaves that out.`);
    }
  };
  const isCrop = (p: HeldPart) => p.cropped.some(Boolean);
  const unread = await overPictures(folder, parts.filter(isCrop).slice(0, MOST_PARTS), signal, async (file, crop) => {
    const { width, height, part, cropped } = crop, edge = (value: number) => fraction(value, height);
    const lines = await linesBetween(file, crop, part[1], part[3]), { from, to } = rowsAround(crop, part[1], part[3]), grey = await greyRows(file, width, from, to, signal);
    if (grey) strips(file, crop, grey, from);
    const cut = cutLines(lines, part, cropped, grey && (([l, t, r, b], y) => strokesAt(grey, width, [l * width, t * height - from, r * width, b * height - from], y * height - from)));
    if (!cut.length) return;
    const said = cut.map(c => "lines" in c
      ? `its ${c.side} edge cuts ${c.lines} lines short, such as ${quote(c.text, 60)} (at ${edge(c.whole)} they show whole)`
      : `its ${c.side} edge goes through the line ${quote(c.text, 60)} (at ${edge(c.whole)} the line shows whole, at ${edge(c.without)} it is left out)`);
    notes.push(`The crop of ${basename(file)} slices text${sampled ? " at the moments checked" : ""}: ${said.join(", and ")}. Edges are fractions of the whole picture. A line cut on purpose can stay.`);
  });
  // Nothing of a picture shown to its own ends is sliced here: only its edges are looked at.
  await overPictures(folder, parts.filter(p => !isCrop(p)).slice(0, MOST_PARTS), signal, async (file, whole) => {
    const grey = await greyRows(file, whole.width, 0, whole.height, signal);
    if (grey) strips(file, whole, grey, 0);
  });
  return { notes, ...(unread && { unread }) };
}

/**
 * How many strokes of a line's letters stand on both sides of `y` in a grey picture, and how many its fullest row has.
 * Undefined where the letters can't be told from what is behind them.
 */
export function strokesAt(grey: Uint8Array, width: number, box: [number, number, number, number], y: number): ReturnType<Strokes> {
  const height = Math.floor(grey.length / width);
  const [x0, y0, x1, y1] = [Math.max(0, Math.round(box[0])), Math.max(0, Math.round(box[1])), Math.min(width, Math.round(box[2])), Math.min(height, Math.round(box[3]))];
  const counts = new Uint32Array(256), all = (x1 - x0) * (y1 - y0);
  if (all <= 0) return undefined;
  for (let row = y0; row < y1; row++) for (let x = x0; x < x1; x++) counts[grey[row * width + x]!]!++;
  const behind = counts.indexOf(Math.max(...counts));
  let far = 0;
  for (let level = 0; level < 256; level++) if (counts[level]! > all * 0.004) far = Math.max(far, Math.abs(level - behind));
  if (far < 40) return undefined;
  const inked = (row: number, x: number) => Math.abs(grey[row * width + x]! - behind) > far * 0.4;
  const strokes = (rows: number[]) => {
    let runs = 0, was = false;
    for (let x = x0; x < x1; x++) { const is = rows.every(row => inked(row, x)); if (is && !was) runs++; was = is; }
    return runs;
  };
  let most = 0;
  for (let row = y0; row < y1; row++) most = Math.max(most, strokes([row]));
  const edge = Math.round(y);
  return { at: edge > 0 && edge < height ? strokes([edge - 1, edge]) : 0, most };
}

/** How deep a strip is looked for, as a share of what is shown: the thin ones first, with the ground right behind them and no line of text in between. */
const STRIP_DEPTHS = [0.015, 0.03, 0.06];
/** A strip runs along at least this much of its edge, and has a piece at least this long: letters along an edge come in short pieces. */
const STRIP_ALONG = 0.15, STRIP_PIECE = 0.1;
/** Greys this close are one ground, this far apart two things. A page's ground is under at least this much of the edge, and paler or darker than a photo's sky. */
const SAME_GROUND = 14, OTHER_THING = 30, GROUND_ALONG = 0.6, MARGIN_ALONG = 0.9, isPage = (shade: number) => shade > 215 || shade < 45;

/**
 * How deep a strip of something else shows along each edge of `part` (left, top, right, bottom, in pixels) of a grey
 * picture: a photo's first rows under a page's last line. The page's flat ground comes first, then, at one depth along
 * much of the edge, what isn't it. Two cards of a finished edit ended in one, and nobody told the model (2026-12-15).
 */
export function strayStrips(grey: Uint8Array, width: number, part: Part): Array<number | undefined> {
  const height = Math.floor(grey.length / width);
  const [x0, y0, x1, y1] = [Math.max(0, Math.round(part[0])), Math.max(0, Math.round(part[1])), Math.min(width, Math.round(part[2])), Math.min(height, Math.round(part[3]))];
  const wide = x1 - x0, tall = y1 - y0;
  const strips = SIDES.map((_, side) => STRIP_DEPTHS.reduce<number | undefined>((found, share) => found ?? strip(side, share), undefined));
  function strip(side: number, share: number) {
    const [along, across] = side % 2 ? [wide, tall] : [tall, wide];
    const at = (i: number, k: number) => side === 0 ? grey[(y0 + i) * width + x0 + k]! : side === 1 ? grey[(y0 + k) * width + x0 + i]!
      : side === 2 ? grey[(y0 + i) * width + x1 - 1 - k]! : grey[(y1 - 1 - k) * width + x0 + i]!;
    const deepest = Math.round(share * Math.min(across, 1.5 * along)), ground = Math.max(6, Math.round(deepest / 2));
    if (deepest < 2 || deepest + ground >= across) return undefined;
    const shades = new Float32Array(along).fill(-1), seen = new Uint32Array(256), last = new Uint32Array(256);
    for (let i = 0; i < along; i++) {
      last[at(i, 0)]!++;
      let low = 255, high = 0;
      for (let k = deepest; k < deepest + ground; k++) { const v = at(i, k); if (v < low) low = v; if (v > high) high = v; }
      if (high - low <= SAME_GROUND) seen[Math.round(shades[i] = (low + high) / 2)]!++;
    }
    // One ground the whole way along: inside a photo, each column has its own.
    const common = seen.indexOf(Math.max(...seen)), onGround = (shade: number) => shade >= 0 && Math.abs(shade - common) <= SAME_GROUND;
    if (!isPage(common) || shades.filter(onGround).length < GROUND_ALONG * along) return undefined;
    // One flat shade from end to end is a margin.
    const margin = last.indexOf(Math.max(...last));
    if (last.subarray(Math.max(0, margin - SAME_GROUND), margin + SAME_GROUND + 1).reduce((n, count) => n + count, 0) >= MARGIN_ALONG * along) return undefined;
    const depths = new Int32Array(along), counts = new Map<number, number>();
    for (const [i, shade] of shades.entries()) {
      if (!onGround(shade)) continue;
      let k = deepest - 1, other = 0;
      while (k >= 0 && Math.abs(at(i, k) - shade) <= SAME_GROUND) k--;
      for (let j = 0; j <= k; j++) if (Math.abs(at(i, j) - shade) > OTHER_THING) other++;
      if (k < 0 || other < 0.8 * (k + 1)) continue;
      depths[i] = k + 1;
      counts.set(k + 1, (counts.get(k + 1) ?? 0) + 1);
    }
    const near = (d: number) => (counts.get(d - 1) ?? 0) + (counts.get(d) ?? 0) + (counts.get(d + 1) ?? 0);
    const deep = [...counts.keys()].reduce((best, d) => near(d) > near(best) ? d : best, 0);
    let piece = 0, longest = 0;
    for (const d of depths) { piece = d && Math.abs(d - deep) <= 1 ? piece + 1 : 0; longest = Math.max(longest, piece); }
    return near(deep) >= STRIP_ALONG * along && longest >= STRIP_PIECE * along ? deep : undefined;
  }
  // The same on another side is the picture's own border.
  return strips.map((deep, i) => deep && [1, 2, 3].some(turn => Math.abs((strips[(i + turn) % 4] ?? -9) - deep) <= 1) ? undefined : deep);
}

/** The file in `folder` that Chrome loaded from `path`, whose first parts name the server and its folder. */
export async function pictureFile(folder: string, path: string): Promise<string | undefined> {
  const parts = path.split("/").filter(Boolean).map(part => { try { return decodeURIComponent(part); } catch { return part; } });
  for (let i = 0; i < parts.length; i++) {
    const file = await fileInDirectoryAsync(folder, parts.slice(i).join("/"));
    if (file) return file;
  }
  return undefined;
}
