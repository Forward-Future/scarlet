import { expect, it } from "vitest";
import { applyLut, readLut } from "./colorLut";

/** Numbers without a pattern, the same every time. */
function numbers(count: number, seed: number) {
  let n = seed;
  return Array.from({ length: count }, () => (n = n * 48271 % 2147483647) / 2147483647);
}
const rows = (values: Array<number | string>) => values.flatMap((_, i) => i % 3 ? [] : [values.slice(i, i + 3).join(" ")]).join("\n");
const COLORS = [[128, 128, 128], [20, 20, 20], [240, 240, 240], [200, 150, 120], [0, 0, 0], [255, 255, 255], [10, 200, 90], [90, 10, 200]];

/** What a look file makes of COLORS. */
function through(file: string) {
  const data = new Uint8ClampedArray(COLORS.flatMap(rgb => [...rgb, 255]));
  applyLut({ data } as ImageData, readLut(file)!);
  return COLORS.map((_, i) => [...data.slice(i * 4, i * 4 + 3)]);
}
/** How far that is from the colors FFmpeg's `lut3d` gave for the same file. */
const furthest = (file: string, ffmpeg: number[][]) => Math.max(...through(file).flatMap((rgb, i) => rgb.map((v, c) => Math.abs(v - ffmpeg[i]![c]!))));

it("reads a look file the way FFmpeg puts it on the video", () => {
  const three = rows(numbers(81, 5).map(v => v.toFixed(6)));
  expect(furthest(`# Made up\nTITLE "Made up"\nLUT_3D_SIZE 3\n${three}\n`,
    [[119, 12, 41], [18, 93, 7], [228, 187, 183], [198, 31, 116], [0, 108, 1], [243, 210, 202], [179, 121, 222], [65, 128, 178]])).toBeLessThanOrEqual(1);
  // One for footage brighter than white.
  expect(furthest(`LUT_3D_SIZE 3\r\nDOMAIN_MIN 0 0 0\r\nDOMAIN_MAX 2 2 2\r\n${three.replaceAll("\n", "\r\n")}\r\n`,
    [[59, 60, 21], [9, 100, 4], [112, 17, 38], [106, 72, 95], [0, 108, 1], [119, 12, 41], [119, 130, 167], [91, 88, 97]])).toBeLessThanOrEqual(1);
  // A .3dl counts its blues first, from a row of its own points.
  expect(furthest(`${Array.from({ length: 17 }, (_, i) => Math.min(1023, i * 64)).join(" ")}\n${rows(numbers(17 ** 3 * 3, 9).map(v => Math.floor(v * 4096)))}\n`,
    [[108, 141, 241], [166, 48, 96], [231, 181, 177], [150, 129, 105], [0, 195, 105], [140, 54, 3], [177, 118, 154], [183, 180, 95]])).toBeLessThanOrEqual(1);
});

// One look, whatever file holds it. Its channels differ, so a wrong order, depth or range shows.
const look = (rgb: number[]) => [0.8 * rgb[0]! ** 2 + 0.2 * rgb[2]!, 0.25 + rgb[1]! / 2, 1 - rgb[2]! ** 2];
/** The look's rows for `size` inputs a side from `from` to `to`, reds first. */
const cube = (size: number, from = 0, to = 1) => {
  const at = (i: number) => from + i % size / (size - 1) * (to - from);
  return Array.from({ length: size ** 3 }, (_, i) => look([at(i), at(Math.floor(i / size)), at(Math.floor(i / size ** 2))]).join(" "));
};
/** The same as a .3dl has them: whole numbers of `bits`, blues first. */
const mesh = (size: number, bits: number) => Array.from({ length: size ** 3 }, (_, i) =>
  look([Math.floor(i / size ** 2), Math.floor(i / size) % size, i % size].map(v => v / (size - 1))).map(v => Math.round(v * (2 ** bits - 1))).join(" "));
const shaper = (size: number) => Array.from({ length: size }, (_, i) => Math.round(i / (size - 1) * 1023)).join(" ");

it.each<[string, string[], number?]>([
  ["an input range, as DaVinci Resolve writes it", ["LUT_3D_SIZE 17", "LUT_3D_INPUT_RANGE 0.0000000000 1.0000000000", "", ...cube(17)]],
  ["an input range wider than the picture's", ["LUT_3D_SIZE 33", "LUT_3D_INPUT_RANGE -0.25 1.25", ...cube(33, -0.25, 1.25)]],
  ["a domain that starts below black", ["LUT_3D_SIZE 33", "DOMAIN_MIN -0.5 -0.5 -0.5", "DOMAIN_MAX 1 1 1", ...cube(33, -0.5)]],
  ["a domain given before the size", ["DOMAIN_MIN 0 0 0", "DOMAIN_MAX 2 2 2", "LUT_3D_SIZE 33", ...cube(33, 0, 2)]],
  ["a domain that isn't one", ["LUT_3D_SIZE 17", "DOMAIN_MAX 0", ...cube(17)]],
  ["a fourth number in every row", ["LUT_3D_SIZE 17", ...cube(17).map(row => `${row} 1.0`)]],
  ["the 12-bit colors of a .3dl", [shaper(17), ...mesh(17, 12)]],
  ["the 10-bit colors of a .3dl", [shaper(17), ...mesh(17, 10)]],
  ["the 16-bit colors of a .3dl", [shaper(17), ...mesh(17, 16)]],
  ["a .3dl's lines about itself", ["3DMESH", "Mesh 5 10", shaper(33), ...mesh(33, 10), "", "LUT8", "gamma 1.0"]],
  ["a .3dl's depth in name, all of it dark", ["3DMESH", "Mesh 4 12", shaper(17), ...mesh(17, 10)], 1023 / 4095],
  ["no first row in a .3dl", mesh(17, 12)],
])("draws a look file with %s in the look's own colors, as the video does", (_, lines, light = 1) => {
  expect(furthest(lines.join("\n"), COLORS.map(rgb => look(rgb.map(v => v / 255)).map(v => v * light * 255)))).toBeLessThanOrEqual(1);
});

it("holds the colors past the ends of a look file's range", () => {
  const ends = COLORS.map(rgb => look(rgb.map(v => Math.min(0.75, Math.max(0.25, v / 255)))).map(v => v * 255));
  expect(furthest(["LUT_3D_SIZE 17", "LUT_3D_INPUT_RANGE 0.25 0.75", ...cube(17, 0.25, 0.75)].join("\n"), ends)).toBeLessThanOrEqual(1);
});

it("leaves every color where it is for a look file that changes nothing", () => {
  expect(through(`LUT_3D_SIZE 2\n${rows([0, 1, 2, 3, 4, 5, 6, 7].flatMap(i => [1, 2, 4].map(c => (i & c ? 1 : 0))))}`)).toEqual(COLORS);
  // The first row of a .3dl of three points looks like one of its colors.
  expect(through(`0 512 1023\n${rows(Array.from({ length: 27 }, (_, i) => [9, 3, 1].map(c => Math.floor(i / c) % 3 / 2 * 4094)).flat())}`)).toEqual(COLORS);
});

it("reads nothing from a file that isn't a 3D look", () => {
  const files = ["", "Not found", "LUT_1D_SIZE 2\n0 0 0\n1 1 1\n", "LUT_3D_SIZE 2\n0 0 0\n1 1 1\n", `LUT_3D_SIZE 2\n${"0 0 none\n".repeat(8)}`];
  expect(files.map(readLut)).toEqual(files.map(() => null));
});
