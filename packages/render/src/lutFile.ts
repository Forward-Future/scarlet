/**
 * A LUT file read and checked before it goes into a project. FFmpeg's `lut3d` reads one layout of `.cube` and one of
 * `.3dl`. It refuses the others that grading programs write, which failed every picture of every clip the LUT was on,
 * or draws them in wrong colours. Those are drawn from a plain copy (`drawableLut`), and a file that holds no LUT is
 * refused when it is added.
 */
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { engineTempFolder } from "./engineTemp.js";

const MOST_LUT_SIZE = 256;

/** A LUT's colours, red changing fastest, and the inputs its first and last points stand for. */
interface Lut {
  size: number;
  rows: number[][];
  min: number[];
  max: number[];
}

const numbers = (line: string) => line.trim().split(/\s+/).map(Number);
const withoutComment = (line: string) => line.replace(/#.*$/, "").trim();

/** A `.cube`'s LUT, or what is wrong with it. */
function readCube(text: string): Lut | string {
  let size: number | undefined, min = [0, 0, 0], max = [1, 1, 1];
  const rows: number[][] = [];
  for (const line of text.split(/\r?\n/).map(withoutComment)) {
    if (!line) continue;
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(line)?.[0];
    if (word === "LUT_1D_SIZE") return "This is a 1D LUT; Scarlet applies 3D LUTs (LUT_3D_SIZE).";
    if (word === "LUT_3D_SIZE") {
      size = Number(line.split(/\s+/)[1]);
      if (!Number.isInteger(size) || size < 2 || size > MOST_LUT_SIZE) return `LUT_3D_SIZE must be a whole number from 2 to ${MOST_LUT_SIZE}.`;
      continue;
    }
    if (word) {
      const [first = NaN, second = NaN, third = NaN] = numbers(line).slice(1);
      if (word === "DOMAIN_MIN") min = [first, second, third];
      if (word === "DOMAIN_MAX") max = [first, second, third];
      if (word === "LUT_3D_INPUT_RANGE") [min, max] = [[first, first, first], [second, second, second]];
      continue; // TITLE and the like say nothing about the colours.
    }
    const row = numbers(line);
    if (row.length !== 3 || row.some(n => !Number.isFinite(n))) return `Line "${line.slice(0, 60)}" isn't three numbers.`;
    rows.push(row);
  }
  if (size === undefined) return "No LUT_3D_SIZE line: this isn't a 3D .cube LUT.";
  if (rows.length !== size ** 3) return `A ${size}-point LUT has ${size ** 3} rows of numbers; this one has ${rows.length}.`;
  // A range that isn't one is no range.
  if (!min.every((low, i) => low < max[i]!)) [min, max] = [[0, 0, 0], [1, 1, 1]];
  return { size, rows, min, max };
}

/**
 * What stands for white in a `.3dl`, whose colours are whole numbers of some depth: the least one that holds them, with
 * a little let by over white, and no less than the depth the file names ("Mesh 4 12": 17 points, 12 bits).
 */
function meshWhite(rows: number[][], named = 0): number {
  const most = rows.reduce((high, row) => Math.max(high, ...row), 0);
  return most <= 1 ? 1 : 2 ** ([8, 10, 12, 14].find(bits => bits >= named && most <= 1.25 * 2 ** bits) ?? 16) - 1;
}

/** A `.3dl`'s LUT, or what is wrong with it. */
function read3dl(text: string): Lut | string {
  const lines = text.split(/\r?\n/).map(withoutComment).filter(Boolean);
  const rows = lines.filter(line => /^[-+\d.\s]+$/.test(line)).map(numbers);
  // The first row is the input shaper, one number per point: three of them for a three-point LUT.
  const points = Math.round(Math.cbrt(rows.length - 1));
  const shaper = rows[0] && (rows[0].length !== 3 || (points ** 3 === rows.length - 1 && points === 3)) ? rows.shift()! : undefined;
  if (rows.some(row => row.length !== 3 || row.some(n => !Number.isFinite(n)))) return "Every row of a .3dl LUT after its first is three numbers.";
  const size = Math.round(Math.cbrt(rows.length));
  if (size < 2 || size ** 3 !== rows.length || (shaper && shaper.length !== size)) return `A .3dl LUT has a cube of rows; this one has ${rows.length}.`;
  const white = meshWhite(rows, Number(lines.find(line => /^mesh\s/i.test(line))?.split(/\s+/)[2]) || 0);
  // Blue changes fastest in a `.3dl`.
  const cube = rows.map((_, i) => rows[(i % size) * size ** 2 + (Math.floor(i / size) % size) * size + Math.floor(i / size ** 2)]!.map(v => v / white));
  return { size, rows: cube, min: [0, 0, 0], max: [1, 1, 1] };
}

function readLut(text: string, extension: string): Lut | string {
  if (/^\.cube$/i.test(extension)) return readCube(text);
  if (/^\.3dl$/i.test(extension)) return read3dl(text);
  return "A LUT is a .cube or .3dl file.";
}

/** What is wrong with a LUT's text, or undefined when Scarlet can draw it. */
export function lutProblem(text: string, extension: string): string | undefined {
  const lut = readLut(text, extension);
  return typeof lut === "string" ? lut : undefined;
}

/** The ranges a `.cube` can give that change nothing. */
const UNIT_RANGE: Record<string, string> = { DOMAIN_MIN: "0,0,0", DOMAIN_MAX: "1,1,1", LUT_3D_INPUT_RANGE: "0,1" };

/**
 * Whether FFmpeg reads a `.cube` by itself, and reads it right. It skips everything above a line that starts with the
 * size, then takes rows, by their first three numbers, until it has them all. Among them it takes titles, comments and
 * domains, in lines of under 512 bytes, and refuses the file over anything else. Every domain starts at 0 to it, and is
 * at least 1 long.
 */
function ffmpegReadsCube(text: string): boolean {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(line => line.startsWith("LUT_3D_SIZE"));
  const size = Number(/^LUT_3D_SIZE[ \t]+([1-9]\d*)/.exec(lines[start] ?? "")?.[1]);
  if (!(size >= 2 && size <= MOST_LUT_SIZE)) return false;
  for (const line of lines.slice(0, start).map(withoutComment)) {
    const [word = "", ...range] = line.split(/\s+/);
    if (word === "LUT_1D_SIZE" || (word in UNIT_RANGE && range.map(Number).join() !== UNIT_RANGE[word])) return false;
  }
  for (let i = start + 1, rows = 0; rows < size ** 3; i++) {
    const line = lines[i];
    if (line === undefined || Buffer.byteLength(line) > 510) return false;
    if (/^[ \t]*[-+.\d][-+.\deE]*(?:[ \t]+[-+.\d][-+.\deE]*){2}/.test(line)) rows++;
    else if (/^DOMAIN_(?:MIN|MAX) /.test(line)) {
      const ends = numbers(withoutComment(line)).slice(1);
      if (!ends.every(line.startsWith("DOMAIN_MIN") ? low => low === 0 : high => high >= 1)) return false;
    } else if (!/^(?:TITLE|[ \t]*(?:#|$))/.test(line)) return false;
  }
  return true;
}

/** The same for a `.3dl`: FFmpeg skips its first line and takes 17 points of 12 bits, whatever the file holds. */
function ffmpegReads3dl(text: string): boolean {
  const [shaper = "", ...lines] = text.split(/\r?\n/).map(withoutComment).filter(Boolean);
  const rows = lines.slice(0, 17 ** 3);
  return numbers(shaper).length === 17 && rows.length === 17 ** 3 && rows.every(row => /^[-+]?\d+(?:\s+[-+]?\d+){2}$/.test(row)) &&
    meshWhite(rows.map(numbers)) === 2 ** 12 - 1;
}

/** A LUT's colours at `points` inputs a side from 0 to 1, between its own points and held at its ends. */
function onUnitRange({ size, rows, min, max }: Lut, points: number): number[][] {
  const places = min.map((low, i) => Array.from({ length: points }, (_, p) =>
    Math.min(1, Math.max(0, (p / (points - 1) - low) / (max[i]! - low))) * (size - 1)));
  const mix = (a: number[], b: number[], part: number) => a.map((v, i) => v + (b[i]! - v) * part);
  const alongRed = (r: number, g: number, b: number) => {
    const line = (g + b * size) * size;
    return mix(rows[line + Math.floor(r)]!, rows[line + Math.ceil(r)]!, r % 1);
  };
  const alongGreen = (r: number, g: number, b: number) => mix(alongRed(r, Math.floor(g), b), alongRed(r, Math.ceil(g), b), g % 1);
  return places[2]!.flatMap(b => places[1]!.flatMap(g => places[0]!.map(r =>
    mix(alongGreen(r, g, Math.floor(b)), alongGreen(r, g, Math.ceil(b)), b % 1))));
}

/** A LUT as the `.cube` FFmpeg reads right: its size, how far its inputs go, and its rows. */
function plainCube(lut: Lut): string {
  const fits = lut.min.every((low, i) => low === 0 && lut.max[i]! >= 1);
  const size = fits ? lut.size : Math.max(65, lut.size);
  return [`LUT_3D_SIZE ${size}`, `DOMAIN_MAX ${(fits ? lut.max : [1, 1, 1]).join(" ")}`,
    ...(fits ? lut.rows : onUnitRange(lut, size)).map(row => row.join(" "))].join("\n") + "\n";
}

let copies = 0;
/** A name of its own for each copy, so a render never reads half of one. */
function writeCopy(text: string): string {
  const file = join(engineTempFolder(), `${++copies}.cube`);
  writeFileSync(file, text);
  return file;
}

const drawn = new Map<string, { stamp: string; file?: string }>();

/**
 * The file FFmpeg draws a LUT from: its own where FFmpeg reads that right, else a plain copy. Undefined for one that
 * holds no LUT. A LUT is read as it is drawn, so one saved before Scarlet could read its layout works without being
 * imported again.
 */
export function drawableLut(file: string): string | undefined {
  // FFmpeg reads a few other kinds, which a project's own folder can hold.
  const extension = /\.(?:cube|3dl)$/i.exec(file)?.[0];
  if (!extension) return file;
  let stamp: string, text: string;
  try {
    const { size, mtimeMs, ctimeMs } = statSync(file);
    stamp = [size, mtimeMs, ctimeMs].join();
    const known = drawn.get(file);
    if (known?.stamp === stamp && (!known.file || existsSync(known.file))) return known.file;
    text = readFileSync(file, "utf8");
  } catch {
    return file; // FFmpeg says why it can't be read.
  }
  let source: string | undefined = file;
  if (!(/^\.cube$/i.test(extension) ? ffmpegReadsCube : ffmpegReads3dl)(text)) {
    const lut = readLut(text, extension);
    source = typeof lut === "string" ? undefined : writeCopy(plainCube(lut));
  }
  drawn.set(file, { stamp, file: source });
  return source;
}
