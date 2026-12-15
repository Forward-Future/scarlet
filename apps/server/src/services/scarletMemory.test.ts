import { expect, it } from "vitest";
import { scarletProcesses } from "./scarletMemory.js";

const rows = `
    6 5 6 ffmpeg
    4 2 4 render
    5 3 5 audio
    1 0 1 system
    2 1 2 scarlet-desktop
    3 2 3 scarlet-engine
    7 3 7 ps
    8 1 8 scarlet-desktop
    9 8 9 scarlet-engine
    10 9 10 ffmpeg
`;

it("counts the desktop, engine and nested helpers once without counting a second copy or the probe", () => {
  for (const name of ["scarlet-desktop", "scarlet-desktop.exe"]) {
    const result = scarletProcesses(rows.replace("scarlet-desktop", name), 3, 2, 7);
    expect(result?.bytes).toBe(20 * 1024);
    expect(result?.pids[0]).toBe(3);
    expect(new Set(result?.pids)).toEqual(new Set([2, 3, 4, 5, 6]));
  }
});

it("does not count a stand-alone engine's launcher, siblings, or an unrelated desktop", () => {
  expect(scarletProcesses(rows.replace("scarlet-desktop", "shell"), 3, 2, 7)?.bytes).toBe(14 * 1024);
  expect(scarletProcesses(rows, 3, 8, 7)?.bytes).toBe(14 * 1024);
  expect(scarletProcesses(rows, 3, undefined, 7)?.bytes).toBe(14 * 1024);
  expect(scarletProcesses(rows, 99, 2)).toBeUndefined();
});
