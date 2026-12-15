/**
 * Lines of text that the edge of a crop goes through. A model picks a crop by looking at the page, and a line sliced in
 * half looks the same to it as one left out: 19 of 84 crops on the cards of four test edits went through one
 * (2026-12-15). What a card shows of each picture is known as it is drawn, so the line is read off the picture itself.
 */
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { fileInDirectoryAsync, resolveFfmpeg, runCapture, type GraphicImageSample } from "@scarlet/render";
import type { Ctx } from "../context.js";
import { quote } from "./activity.js";
import { stillText, type StillLine } from "./stillText.js";

/** Part of a picture: left, top, right, bottom as fractions of it. */
export type Part = [number, number, number, number];
/** A picture's part that a graphic holds in view, and whether each side is a crop's edge (not the video's own, a fade, or the picture's end). */
export interface HeldPart { path: string; width: number; height: number; part: Part; cropped: [boolean, boolean, boolean, boolean]; size: number }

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
        if ((s.opacity ?? 1) < DRAWN || s.x === undefined || s.y === undefined || !s.naturalWidth || !s.naturalHeight) continue;
        if (s.width < page.width * LEAST_WIDE || s.height < page.height * LEAST_TALL) continue;
        const part: Part = [s.sourceLeft ?? 0, s.sourceTop ?? 0, s.sourceRight ?? 1, s.sourceBottom ?? 1];
        const end = [part[0] <= 0.001, part[1] <= 0.0005, part[2] >= 0.999, part[3] >= 0.9995];
        const frame = [s.x <= 1, s.y <= 1, s.x + s.width >= page.width - 1, s.y + s.height >= page.height - 1];
        const cropped = end.map((ends, i) => !ends && !frame[i] && !s.faded) as HeldPart["cropped"];
        if (!cropped.some(Boolean)) continue;
        seen.set(`${s.path}|${part.map(edge => edge.toFixed(4)).join()}`, { path: s.path, width: s.naturalWidth, height: s.naturalHeight, part, cropped, size: s.width * s.height });
      }
      frames.set(at, seen);
    },
    /** The parts that stay in view, the largest first. */
    held(duration: number): HeldPart[] {
      const times = [...frames.keys()].sort((a, b) => a - b), seconds = new Map<string, { part: HeldPart; seconds: number }>();
      for (const [i, at] of times.entries()) for (const [key, part] of frames.get(at)!) {
        const known = seconds.get(key) ?? { part, seconds: 0 };
        known.seconds += (times[i + 1] ?? duration) - at;
        seconds.set(key, known);
      }
      return [...seconds.values()].filter(s => s.seconds >= Math.min(HELD_SECONDS, duration / 2)).map(s => s.part).sort((a, b) => b.size - a.size);
    },
  };
}

/** A box the reader draws round a line has this much air above and below its letters: an edge there cuts nothing. */
const AIR = 0.25;
/** A line of which less than this share is inside the crop's sides stands beside it. */
const WITHIN = 0.4;

export interface CutLine { side: "top" | "bottom"; text: string; /** Where the edge would show the line whole, and where it would leave it out. */ whole: number; without: number }
export interface CutEnds { side: "left" | "right"; text: string; lines: number; /** Where the edge would show them whole. */ whole: number }

/** The lines the edges of `part` go through, of a picture's `lines`. */
export function cutLines(lines: readonly Pick<StillLine, "text" | "box">[], part: Part, cropped: HeldPart["cropped"]): Array<CutLine | CutEnds> {
  const [left, top, right, bottom] = part, found: Array<CutLine | CutEnds> = [];
  const inColumn = ({ box: [l, , r] }: Pick<StillLine, "box">) => Math.min(r, right) - Math.max(l, left) > WITHIN * (r - l);
  const column = lines.filter(inColumn);
  const middle = ({ box: [, t, , b] }: Pick<StillLine, "box">) => (t + b) / 2;
  /** Where an edge clears a line: half way to the next one, so that isn't cut instead, and no further than half a line's height. */
  const above = ({ box: [, t, , b] }: Pick<StillLine, "box">) => (t + Math.max(0, t - (b - t), ...column.filter(l => middle(l) <= t).map(l => l.box[3]))) / 2;
  const below = ({ box: [, t, , b] }: Pick<StillLine, "box">) => (b + Math.min(1, b + (b - t), ...column.filter(l => middle(l) >= b).map(l => l.box[1]))) / 2;
  for (const [i, side, edge] of [[1, "top", top], [3, "bottom", bottom]] as const) {
    if (!cropped[i]) continue;
    const through = column.filter(({ box: [, t, , b] }) => edge > t + AIR * (b - t) && edge < b - AIR * (b - t))
      .sort((a, b) => b.text.length - a.text.length)[0];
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

/** Reading takes about a second a crop: these many of the largest are read. */
const MOST_PARTS = 4;
/** How far past the crop is read, as a share of the picture's width: more than the tallest headline's line. */
const PAST = 0.08;

/** Read the pictures in `folder` where a graphic crops them, and say which lines each crop goes through and where it would clear them. */
export async function cutLineNotes(ctx: Ctx, folder: string, parts: readonly HeldPart[], signal: AbortSignal): Promise<string[]> {
  const notes: string[] = [];
  for (const { path, width, height, part, cropped } of parts.slice(0, MOST_PARTS)) {
    const file = await pictureFile(folder, path);
    if (!file) continue;
    const past = Math.round(width * PAST), from = Math.max(0, Math.floor(part[1] * height) - past), to = Math.min(height, Math.ceil(part[3] * height) + past);
    const whole = from === 0 && to === height;
    const picture = whole ? await readFile(file) : (await runCapture(resolveFfmpeg(), ["-hide_banner", "-nostdin", "-v", "error", "-i", file,
      "-vf", `crop=${width}:${to - from}:0:${from}`, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-compression_level", "1", "pipe:1"], { signal, maxStdout: 512 * 1024 * 1024 })).stdout;
    const lines = (await stillText(ctx, picture, signal)).lines.map(({ text, box: [l, t, r, b] }) => ({ text,
      box: [l, (from + t * (to - from)) / height, r, (from + b * (to - from)) / height] as StillLine["box"] }));
    const cut = cutLines(lines, part, cropped);
    if (!cut.length) continue;
    const edge = (value: number) => String(Number(value.toFixed(height > 8000 ? 5 : 4)));
    const said = cut.map(c => "lines" in c
      ? `its ${c.side} edge cuts ${c.lines} lines short, such as ${quote(c.text, 60)} (at ${edge(c.whole)} they show whole)`
      : `its ${c.side} edge goes through the line ${quote(c.text, 60)} (at ${edge(c.whole)} the line shows whole, at ${edge(c.without)} it is left out)`);
    notes.push(`The crop of ${basename(file)} slices text: ${said.join(", and ")}. Edges are fractions of the whole picture. A line cut on purpose can stay.`);
  }
  return notes;
}

/** The file in `folder` that Chrome loaded from `path`, whose first parts name the server and its folder. */
async function pictureFile(folder: string, path: string): Promise<string | undefined> {
  const parts = path.split("/").filter(Boolean).map(part => { try { return decodeURIComponent(part); } catch { return part; } });
  for (let i = 0; i < parts.length; i++) {
    const file = await fileInDirectoryAsync(folder, parts.slice(i).join("/"));
    if (file) return file;
  }
  return undefined;
}
