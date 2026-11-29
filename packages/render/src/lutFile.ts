/**
 * A LUT file checked before it goes into a project: FFmpeg's `lut3d` reads `.cube` and `.3dl`, and a file it can't
 * read would fail every picture of every clip it is on, so it is checked when it is added instead.
 */

const MOST_LUT_SIZE = 256;

const numbers = (line: string) => line.trim().split(/\s+/).map(Number);

/** What is wrong with a LUT's text, or undefined when FFmpeg can read it. */
export function lutProblem(text: string, extension: string): string | undefined {
  const lines = text.split(/\r?\n/).map(line => line.replace(/#.*$/, "").trim()).filter(Boolean);
  if (/^\.cube$/i.test(extension)) {
    let size: number | undefined, rows = 0;
    for (const line of lines) {
      const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(line)?.[0];
      if (word === "LUT_1D_SIZE") return "This is a 1D LUT; Scarlet applies 3D LUTs (LUT_3D_SIZE).";
      if (word === "LUT_3D_SIZE") {
        size = Number(line.split(/\s+/)[1]);
        if (!Number.isInteger(size) || size < 2 || size > MOST_LUT_SIZE) return `LUT_3D_SIZE must be a whole number from 2 to ${MOST_LUT_SIZE}.`;
        continue;
      }
      if (word) continue; // TITLE, DOMAIN_MIN, DOMAIN_MAX, LUT_3D_INPUT_RANGE and the like.
      const row = numbers(line);
      if (row.length !== 3 || row.some(n => !Number.isFinite(n))) return `Line "${line.slice(0, 60)}" isn't three numbers.`;
      rows++;
    }
    if (size === undefined) return "No LUT_3D_SIZE line: this isn't a 3D .cube LUT.";
    if (rows !== size ** 3) return `A ${size}-point LUT has ${size ** 3} rows of numbers; this one has ${rows}.`;
    return undefined;
  }
  if (/^\.3dl$/i.test(extension)) {
    const rows = lines.filter(line => /^[-+\d.\s]+$/.test(line)).map(numbers);
    // The first row is the input shaper, one number per point: three of them for a three-point LUT.
    const points = Math.round(Math.cbrt(rows.length - 1));
    const shaper = rows[0] && (rows[0].length !== 3 || (points ** 3 === rows.length - 1 && points === 3)) ? rows.shift()! : undefined;
    if (rows.some(row => row.length !== 3 || row.some(n => !Number.isFinite(n)))) return "Every row of a .3dl LUT after its first is three numbers.";
    const size = Math.round(Math.cbrt(rows.length));
    if (size < 2 || size ** 3 !== rows.length || (shaper && shaper.length !== size)) return `A .3dl LUT has a cube of rows; this one has ${rows.length}.`;
    return undefined;
  }
  return "A LUT is a .cube or .3dl file.";
}
