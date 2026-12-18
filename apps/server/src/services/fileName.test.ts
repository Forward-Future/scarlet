import { expect, it } from "vitest";
import { exportFileNames } from "./fileName.js";

const one = (template: string, project: string, mix: string) => exportFileNames(template, project, [mix])?.[0];

it("names each mix from the template", () => {
  expect(exportFileNames("{project} - {mix}", "Launch", ["main", "Shorts"])).toEqual(["Launch - main.mp4", "Launch - Shorts.mp4"]);
  expect(one("{mix}.MP4", "Launch", "main")).toBe("main.mp4");
  // Filled once: a project's own name is never read as a placeholder.
  expect(one("{project} - {mix}", "{mix}", "main")).toBe("{mix} - main.mp4");
});

it("refuses a folder, another placeholder or no name", () => {
  for (const template of ["{project}/{mix}", "..\\{mix}", "{date} - {mix}", "{}", " ", ".mp4"]) expect(exportFileNames(template, "Launch", ["main"]), template).toBeUndefined();
});

it("makes a name every system can save", () => {
  expect(one("{project} - {mix}", "A/B: \"test\"?", "9:16 <v2>|*")).toBe("A B test - 9 16 v2.mp4");
  expect(one("{mix}", "", "../../etc")).toBe("etc.mp4");
  expect(one("{mix}", "", "Final... ")).toBe("Final.mp4");
  expect(one("{mix}", "", "line\nbreak\u202egpj")).toBe("line breakgpj.mp4");
  expect(one("{mix}", "", "???")).toBe("video.mp4");
  for (const device of ["CON", "nul", "Com1", "lpt9.old"]) expect(one("{mix}", "", device)).toMatch(/^(CON_|nul_|Com1_|lpt9_\.old)\.mp4$/);
  expect(one("{mix}", "", "Console")).toBe("Console.mp4");
});

it("tells apart names a disk would take for the same file", () => {
  expect(exportFileNames("{mix}", "", ["Cut", "cut", "CUT?", "Cut (2)"])).toEqual(["Cut.mp4", "cut (2).mp4", "CUT (3).mp4", "Cut (2) (2).mp4"]);
  expect(exportFileNames("{mix}", "", ["Caf\u00e9", "Cafe\u0301"])).toEqual(["Caf\u00e9.mp4", "Caf\u00e9 (2).mp4"]);
  expect(exportFileNames("{project}", "Launch", ["a", "b"])).toEqual(["Launch.mp4", "Launch (2).mp4"]);
});

it("keeps a long name within what a disk takes, on whole characters", () => {
  const names = exportFileNames("{mix}", "", ["\u{1f3ac}".repeat(100), "\u{1f3ac}".repeat(101)])!;
  for (const name of names) {
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
    expect(name).toMatch(/^\u{1f3ac}+( \(2\))?\.mp4$/u);
  }
  expect(new Set(names).size).toBe(2);
});
