import { describe, expect, it } from "vitest";
import { lutProblem } from "./lutFile.js";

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
