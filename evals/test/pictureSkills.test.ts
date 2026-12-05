import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { skillExtends } from "../../packages/shared/src/skillCommands.ts";

const guide = (name: string) => readFileSync(new URL(`../../skills/${name}/SKILL.md`, import.meta.url), "utf8");

it("includes the camera inset instructions in the talking-head edit", () => {
  expect(skillExtends({ content: guide("matt-talking-head") })).toContain("frame-screen");
  const inset = guide("frame-screen").split(/\r?\n\s*\r?\n/).find(p =>
    /\bcamera\b/i.test(p) && /\bbottom[\s-]+right\b/i.test(p));
  expect(inset).toMatch(/\bhead and shoulders\b/i);
  expect(inset).toMatch(/\b(?:same|fixed|consistent) size\b/i);
});
