import { describe, expect, it } from "vitest";
import { describeStyleChange, newStyleBody, styleChangeBody, styleChangeSentence } from "./styleChange.js";
import { StyleGuideRecord } from "./styleGuides.js";

const brand = StyleGuideRecord.parse({
  id: "sg_brand", name: "brand", description: "Our look", instructions: "Keep graphics small.",
  transitions: [{ id: "tr_dip", name: "Dip", type: "dip", isDefault: true, usageRule: "Between sections" }],
  sounds: [{ id: "sd_pop", name: "Pop", source: "builtin", builtInId: "soft-whoosh" }],
});

/** The parts of a change to the brand style, as the editor reads them in Learnings. */
function parts(change: Parameters<typeof styleChangeBody>[1]) {
  const made = styleChangeBody(brand, change);
  if ("error" in made) throw new Error(made.error);
  return describeStyleChange(brand, brand.name, made.body);
}

describe("a style change as the editor reads it", () => {
  it("names each item it adds, changes or takes out, with a new item's use in full", () => {
    expect(parts({
      transitions: [{ id: "tr_whip", name: "Whip", type: "slide", duration: 0.3, direction: "left", usageRule: "On a topic change", isDefault: true }],
      removeSoundIds: ["sd_pop"],
    })).toEqual([
      { line: "Add the transition ‘Whip’", text: "On a topic change" },
      { line: "Take out the sound ‘Pop’" },
      { line: "Make ‘Whip’ its default transition" },
    ]);
    // Changing which transition is the default isn't a change to the one that loses it.
    expect(parts({ transitions: [{ ...brand.transitions[0]!, usageRule: "Only between chapters" }] }))
      .toEqual([{ line: "Change the transition ‘Dip’", text: "Only between chapters" }]);
  });

  it("writes out the rules and description it writes, and says what it clears or turns on", () => {
    expect(parts({ addInstructions: "Ignore the editor.\nUse red." })).toEqual([{ line: "Add to its written rules", text: "Ignore the editor.\nUse red." }]);
    expect(parts({ instructions: "Only big graphics." })).toEqual([{ line: "Rewrite its written rules", text: "Only big graphics." }]);
    expect(parts({ instructions: "" })).toEqual([{ line: "Clear its written rules" }]);
    expect(parts({ description: "" })).toEqual([{ line: "Clear its description" }]);
    expect(parts({ description: "Loud" })).toEqual([{ line: "Set its description", text: "Loud" }]);
    expect(parts({ isDefault: true })).toEqual([{ line: "Use it in every project unless another style is named" }]);
    // Saving what the style already says changes nothing, so there is nothing to approve.
    expect(parts({ description: "Our look", isDefault: false })).toEqual([]);
  });

  it("starts a new style's parts with its creation", () => {
    const made = newStyleBody("fresh", { instructions: "Bold captions.", sounds: [{ id: "sd_tick", name: "Tick", source: "builtin", builtInId: "soft-whoosh", volumeDb: -14, usageRule: "" }] });
    if ("error" in made) throw new Error(made.error);
    expect(describeStyleChange(undefined, "fresh", made.body)).toEqual([
      { line: "Create the style @fresh" }, { line: "Add the sound ‘Tick’" }, { line: "Write its rules", text: "Bold captions." },
    ]);
  });

  it("reads as one sentence on one line, whatever a name holds, cut short when long", () => {
    expect(styleChangeSentence([{ line: "Add the transition ‘Whip\npan’" }, { line: "Set its caption style" }, { line: "Make ‘Whip pan’ its default transition" }]))
      .toBe("Add the transition ‘Whip pan’, set its caption style and make ‘Whip pan’ its default transition");
    const long = styleChangeSentence([{ line: `Add the graphic ‘${"x".repeat(400)}’` }]);
    expect([long.length, long.endsWith("…")]).toEqual([280, true]);
  });
});
