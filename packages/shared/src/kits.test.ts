import { describe, expect, it } from "vitest";
import { kitReferences, renameReferences, withNeeded } from "./kits.js";

const renamed = { skills: new Map([["dialogue-pass", "dialogue-pass-matt"], ["b-roll", "b-roll-matt"]]), styles: new Map([["neon", "neon-matt"]]) };

describe("renameReferences", () => {
  it("renames each call of a renamed skill and each mention of a renamed style", () => {
    expect(renameReferences("Run /dialogue-pass, then `/b-roll` (or **/b-roll**). Use @neon.", renamed))
      .toBe("Run /dialogue-pass-matt, then `/b-roll-matt` (or **/b-roll-matt**). Use @neon-matt.");
  });

  it("leaves paths, emails, longer names and everything else alone", () => {
    const text = "/media/dialogue-pass/x /dialogue-pass-two me@neon.com @neon-dark dialogue-pass neon";
    expect(renameReferences(text, renamed)).toBe(text);
  });

  it("renames what a header extends and keeps the command it runs", () => {
    expect(renameReferences("---\nname: mine\nextends: dialogue-pass, /b-roll, other\nruns: /dialogue-pass\n---\n\nBody.", renamed))
      .toBe("---\nname: mine\nextends: dialogue-pass-matt, /b-roll-matt, other\nruns: /dialogue-pass\n---\n\nBody.");
  });
});

it("finds the skills and styles a text uses", () => {
  expect(kitReferences("---\nextends: base\nruns: dialogue-pass\n---\nCall `/b-roll` with @neon.")).toEqual({ skills: ["base", "b-roll"], styles: ["neon"] });
});

it("brings along what the chosen items use, and what those use", () => {
  const items = [{ id: "a", uses: ["b"] }, { id: "b", uses: ["c", "a"] }, { id: "c", uses: [] }, { id: "d", uses: [] }];
  expect([...withNeeded(items, ["a"])].sort()).toEqual(["a", "b", "c"]);
});
