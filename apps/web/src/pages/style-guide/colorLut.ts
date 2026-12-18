/** A look file's points: the inputs its first and last stand for, how far apart its reds, greens and blues are kept, and the color at each. */
export interface ColorLut {
  size: number;
  min: number[];
  max: number[];
  strides: number[];
  points: Float32Array;
}

/** What stands for white in a .3dl: the least depth that holds its colors, with a little let by over white, and no less than it names. */
function meshWhite(rows: number[][], named: number): number {
  const most = rows.reduce((high, row) => Math.max(high, ...row), 0);
  return most <= 1 ? 1 : 2 ** ([8, 10, 12, 14].find(bits => bits >= named && most <= 1.25 * 2 ** bits) ?? 16) - 1;
}

/** Reads a 3D .cube or .3dl look file in every layout a video takes one in (packages/render/src/lutFile.ts). Null when it isn't one. */
export function readLut(text: string): ColorLut | null {
  let cube: number | undefined, depth = 0, min = [0, 0, 0], max = [1, 1, 1];
  let rows: number[][] = [];
  for (const line of text.split(/\r?\n/)) {
    const words = line.replace(/#.*/, "").trim().split(/\s+/), row = words.map(Number);
    const [, first = NaN, second = NaN, third = NaN] = row;
    if (words[0] === "LUT_1D_SIZE") return null;
    if (words[0] === "LUT_3D_SIZE") cube = first;
    else if (words[0] === "DOMAIN_MIN") min = [first, second, third];
    else if (words[0] === "DOMAIN_MAX") max = [first, second, third];
    else if (words[0] === "LUT_3D_INPUT_RANGE") [min, max] = [[first, first, first], [second, second, second]];
    else if (/^mesh$/i.test(words[0]!)) depth = second || 0;
    else if (words[0] && row.every(Number.isFinite)) rows.push(row);
  }
  if (cube === undefined) {
    // A .3dl opens with a row of its own points, one number for each: three of them for one of three points.
    if (rows[0]?.length !== 3 || rows.length === 28) rows.shift();
    const white = meshWhite(rows, depth);
    rows = rows.map(row => row.map(v => v / white));
  } else {
    rows = rows.map(row => row.slice(0, 3));
  }
  const size = cube ?? Math.round(Math.cbrt(rows.length));
  if (!(size >= 2) || rows.length !== size ** 3 || rows.some(row => row.length !== 3)) return null;
  // A range that isn't one is no range.
  if (!min.every((low, c) => low < max[c]!)) [min, max] = [[0, 0, 0], [1, 1, 1]];
  return { size, min, max, strides: cube ? [1, size, size * size] : [size * size, size, 1], points: Float32Array.from(rows.flat()) };
}

/** Puts a look file on a picture. Between its points it goes from the one below along each color in turn, the furthest past first. */
export function applyLut({ data }: ImageData, { size, min, max, strides, points }: ColorLut) {
  const past = [0, 0, 0];
  for (let i = 0; i < data.length; i += 4) {
    let at = 0;
    for (let c = 0; c < 3; c++) {
      const place = Math.min(1, Math.max(0, (data[i + c]! / 255 - min[c]!) / (max[c]! - min[c]!))) * (size - 1);
      const below = Math.min(size - 2, Math.floor(place));
      past[c] = place - below;
      at += below * strides[c]!;
    }
    const color = [points[at * 3]!, points[at * 3 + 1]!, points[at * 3 + 2]!];
    for (const c of [0, 1, 2].sort((a, b) => past[b]! - past[a]!)) {
      const next = at + strides[c]!;
      for (let k = 0; k < 3; k++) color[k]! += past[c]! * (points[next * 3 + k]! - points[at * 3 + k]!);
      at = next;
    }
    for (let k = 0; k < 3; k++) data[i + k] = color[k]! * 255;
  }
}
