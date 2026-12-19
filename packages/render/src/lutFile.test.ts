import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import { effectFilters, extractFrame, lutFileStamps, resolveFfmpeg, runCapture } from "./index.js";
import { drawableLut, lutProblem } from "./lutFile.js";

const cube = (size: number, rows = size ** 3) =>
  [`TITLE "Look"`, `# a comment`, `LUT_3D_SIZE ${size}`, "DOMAIN_MIN 0 0 0", ...Array.from({ length: rows }, () => "0.1 0.2 0.3")].join("\n");

describe("lutProblem", () => {
  it("accepts a whole 3D .cube and a .3dl", () => {
    expect(lutProblem(cube(2), ".cube")).toBeUndefined();
    expect(lutProblem(cube(3).replace(/\n/g, "\r\n"), ".CUBE")).toBeUndefined();
    expect(lutProblem(["0 512 1023", ...Array.from({ length: 27 }, () => "0 512 1023")].join("\n"), ".3dl")).toBeUndefined();
  });

  it("says what is wrong with one FFmpeg couldn't read", () => {
    expect(lutProblem(cube(3, 26), ".cube")).toMatch(/27 rows.*26/);
    expect(lutProblem("LUT_1D_SIZE 1024\n0 0 0", ".cube")).toMatch(/1D/);
    expect(lutProblem("0 0 0\n1 1 1", ".cube")).toMatch(/LUT_3D_SIZE/);
    expect(lutProblem(cube(2).replace("0.1 0.2 0.3", "0.1 oops 0.3"), ".cube")).toMatch(/three numbers/);
    expect(lutProblem(cube(2), ".png")).toMatch(/\.cube or \.3dl/);
  });
});

describe("a LUT file in the layouts other programs write", () => {
  let dir: string;
  beforeAll(async () => { dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-lut-layouts-"))); });
  afterAll(() => fs.rm(dir, { recursive: true, force: true }));

  // One look, whatever file holds it. Its channels differ, so a wrong order, depth or range shows.
  const look = (r: number, g: number, b: number) => [0.8 * r * r + 0.2 * b, 0.25 + g / 2, 1 - b * b];
  /** The look's rows as a `.cube` has them, red changing fastest, for inputs from `from` to `to`. */
  const cubeRows = (size: number, from = 0, to = 1, input = (v: number) => v) => {
    const at = Array.from({ length: size }, (_, i) => input(from + i / (size - 1) * (to - from)));
    return at.flatMap(b => at.flatMap(g => at.map(r => look(r, g, b).map(v => v.toFixed(6)).join(" "))));
  };
  /** The same as a `.3dl` has them: whole numbers of `bits`, blue changing fastest. */
  const meshRows = (size: number, bits: number) => {
    const at = Array.from({ length: size }, (_, i) => i / (size - 1));
    return at.flatMap(r => at.flatMap(g => at.map(b => look(r, g, b).map(v => Math.round(v * (2 ** bits - 1))).join(" "))));
  };
  const mesh = (size: number) => Array.from({ length: size }, (_, i) => Math.round(i / (size - 1) * 1023)).join(" ");
  /** What a clip with the LUT on it shows, for every colour of a 16-point grid. */
  const drawn = async (file: string) => {
    const [filter] = effectFilters([{ type: "lut", params: { file }, enabled: true }], "video", { mediaRoot: dir, warn: message => { throw new Error(message); } });
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "haldclutsrc=4", "-vf", `format=gbrp,${filter},format=rgb24`, "-frames:v", "1", "-f", "rawvideo", "-"]);
    return { filter: filter!, colors: Buffer.from(stdout) };
  };
  const furthest = (a: Buffer, b: Buffer) => a.reduce((most, v, i) => Math.max(most, Math.abs(v - b[i]!)), a.length === b.length ? 0 : 255);

  it.each<[string, string, string[], ((v: number) => number)?]>([
    ["an input range after the size, as DaVinci Resolve writes it", "resolve.cube", ["LUT_3D_SIZE 33", "LUT_3D_INPUT_RANGE 0.0000000000 1.0000000000", "", ...cubeRows(33)]],
    ["an input range wider than the picture's", "wide.cube", ["LUT_3D_SIZE 33", "LUT_3D_INPUT_RANGE -0.25 1.25", ...cubeRows(33, -0.25, 1.25)]],
    ["an input range narrower than the picture's", "narrow.cube", ["LUT_3D_SIZE 17", "LUT_3D_INPUT_RANGE 0.25 0.75", ...cubeRows(17, 0.25, 0.75)], v => Math.min(0.75, Math.max(0.25, v))],
    ["a domain that starts below black", "below.cube", ["LUT_3D_SIZE 33", "DOMAIN_MIN -0.5 -0.5 -0.5", "DOMAIN_MAX 1 1 1", ...cubeRows(33, -0.5, 1)]],
    ["a domain given before the size", "before.cube", ["DOMAIN_MIN 0 0 0", "DOMAIN_MAX 2 2 2", "LUT_3D_SIZE 33", ...cubeRows(33, 0, 2)]],
    ["its size after its rows", "after.cube", [...cubeRows(17), "LUT_3D_SIZE 17"]],
    ["a byte-order mark before the size", "mark.cube", ["\uFEFFLUT_3D_SIZE 17", ...cubeRows(17)]],
    ["an indented size", "indented.cube", ["  LUT_3D_SIZE 17", ...cubeRows(17)]],
    ["a word FFmpeg doesn't know after the size", "word.cube", ["LUT_3D_SIZE 17", 'BMD_TITLE "Look"', ...cubeRows(17)]],
    ["a 12-bit .3dl of 17 points", "twelve.3dl", [mesh(17), ...meshRows(17, 12)]],
    ["a 10-bit .3dl of 17 points", "ten.3dl", [mesh(17), ...meshRows(17, 10)]],
    ["a 16-bit .3dl of 17 points", "sixteen.3dl", [mesh(17), ...meshRows(17, 16)]],
    ["a 12-bit .3dl with a color over its white", "over.3dl", [mesh(17), ...meshRows(17, 12).slice(0, -1), "4200 3071 0"]],
    ["a 12-bit .3dl of 33 points", "large.3dl", [mesh(33), ...meshRows(33, 12)]],
    ["a .3dl that names its mesh and depth", "named.3dl", ["3DMESH", "Mesh 5 10", mesh(33), ...meshRows(33, 10), "", "LUT8", "gamma 1.0"]],
    ["a .3dl without its first row", "short.3dl", meshRows(17, 12)],
  ])("draws one with %s in the colors of a plain .cube of the look", async (_, name, lines, input) => {
    await fs.writeFile(path.join(dir, name), lines.join("\n") + "\n");
    expect(lutProblem(await fs.readFile(path.join(dir, name), "utf8"), path.extname(name))).toBeUndefined();
    await fs.writeFile(path.join(dir, "plain.cube"), ["LUT_3D_SIZE 33", ...cubeRows(33, 0, 1, input)].join("\n") + "\n");
    expect(furthest((await drawn(name)).colors, (await drawn("plain.cube")).colors)).toBeLessThanOrEqual(2);
  });

  it("hands FFmpeg the file itself when it reads it right, and keeps what was cached with it", async () => {
    const files: Record<string, string[]> = {
      "clean.cube": ["LUT_3D_SIZE 17", ...cubeRows(17)],
      "titled.cube": ["# Exported", "MADE_WITH a grading program", "LUT_3D_SIZE\t17 ", 'TITLE "Look"', "DOMAIN_MIN 0 0 0", "DOMAIN_MAX 1 1 1", "", `  # ${"rows ".repeat(90)}`, ...cubeRows(17)],
      // A style kept any file as it came, so these play today though none of them can be added.
      "noted.cube": ['"Look" 2026-01-02', "0 0 0", "LUT_3D_SIZE 17", ...cubeRows(17), "<end>"],
      "alpha.cube": ["LUT_3D_SIZE 17", ...cubeRows(17).map(row => `${row} 1.0`)],
      "bright.cube": ["LUT_3D_SIZE 33", "DOMAIN_MAX 2 2 2", ...cubeRows(33, 0, 2)],
      "twelve.3dl": [mesh(17), ...meshRows(17, 12)],
      "ranged.cube": ["LUT_3D_SIZE 17", "LUT_3D_INPUT_RANGE 0 1", ...cubeRows(17)],
      "ten.3dl": [mesh(17), ...meshRows(17, 10)],
    };
    await fs.writeFile(path.join(dir, "plain.cube"), ["LUT_3D_SIZE 33", ...cubeRows(33)].join("\n"));
    const plain = (await drawn("plain.cube")).colors;
    const project = createProject("LUTs");
    const timeline = timelineFromKeepRanges(project.id, "m1", [{ start: 0, end: 1 }]);
    timeline.tracks[0]!.effects = Object.keys(files).map(file => ({ type: "lut", params: { file }, enabled: true }));
    for (const [name, lines] of Object.entries(files)) await fs.writeFile(path.join(dir, name), lines.join("\r\n") + "\r\n");
    const own = [];
    for (const name of Object.keys(files)) {
      const { filter, colors } = await drawn(name);
      expect([name, furthest(colors, plain) <= 2]).toEqual([name, true]);
      if (filter.includes(name)) own.push(name);
    }
    expect(own).toEqual(["clean.cube", "titled.cube", "noted.cube", "alpha.cube", "bright.cube", "twelve.3dl"]);
    // Sections drawn from a LUT FFmpeg misread are drawn again. Every other section keeps the stamp it was cached with.
    const stamps = new Map(lutFileStamps(timeline, dir).map(([name, stamp]) => [name, (stamp as unknown[]).length]));
    expect(Object.fromEntries(stamps)).toEqual({
      "clean.cube": 4, "titled.cube": 4, "noted.cube": 4, "alpha.cube": 4, "bright.cube": 4, "twelve.3dl": 4, "ranged.cube": 5, "ten.3dl": 5,
    });
  });

  it("reads a changed file again, and writes its plain copy again when the system cleared it", async () => {
    const file = path.join(dir, "changed.cube");
    await fs.writeFile(file, ["LUT_3D_SIZE 17", "LUT_3D_INPUT_RANGE 0 1", ...cubeRows(17)].join("\n"));
    const first = await drawn("changed.cube");
    await fs.rm(path.dirname(drawableLut(file)!), { recursive: true });
    expect((await drawn("changed.cube")).colors).toEqual(first.colors);
    await fs.writeFile(file, ["LUT_3D_SIZE 2", "LUT_3D_INPUT_RANGE 0 1", ...Array.from({ length: 8 }, () => "1 0 0")].join("\n"));
    expect([...(await drawn("changed.cube")).colors.subarray(0, 3)]).toEqual([255, 0, 0]);
  });

  it("lays one over a single frame in the same colors", async () => {
    const picture = path.join(dir, "frame.png");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "haldclutsrc=4", "-frames:v", "1", "-y", picture]);
    await fs.writeFile(path.join(dir, "over.cube"), ["LUT_3D_SIZE 33", "LUT_3D_INPUT_RANGE 0 1", ...cubeRows(33)].join("\n"));
    await fs.writeFile(path.join(dir, "plain.cube"), ["LUT_3D_SIZE 33", ...cubeRows(33)].join("\n"));
    const over = (name: string) => extractFrame(picture, 0, { width: 64, format: "png", lut: path.join(dir, name) });
    expect(await over("over.cube")).toEqual(await over("plain.cube"));
  });

  it("leaves out, with a warning, a file kept as a LUT that holds none, and draws again what was cached with it", async () => {
    await fs.writeFile(path.join(dir, "page.cube"), "<!doctype html>\n<title>Not found</title>\n");
    // FFmpeg draws this one in wrong colours, as it takes the curve's rows for the cube's.
    await fs.writeFile(path.join(dir, "curve.cube"), ["LUT_1D_SIZE 4", "LUT_3D_SIZE 2", "0 0 0", "0.4 0.4 0.4", "0.7 0.7 0.7", "1 1 1", ...cubeRows(2)].join("\n"));
    const effects = ["curve.cube", "page.cube"].map(file => ({ type: "lut", params: { file }, enabled: true }));
    const warn = vi.fn();
    expect(effectFilters(effects, "video", { mediaRoot: dir, warn })).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
    const timeline = timelineFromKeepRanges("p", "m1", [{ start: 0, end: 1 }]);
    timeline.tracks[0]!.effects = effects;
    // As one that was deleted: neither has a part in the picture.
    expect(lutFileStamps(timeline, dir)).toEqual([["curve.cube", null], ["page.cube", null]]);
  });
});
