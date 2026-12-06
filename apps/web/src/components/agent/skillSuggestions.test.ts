import { describe, expect, it } from "vitest";
import type { SkillCommand } from "../../stores/skills";
import { skillDisplayLabel, suggestedSkills } from "./skillSuggestions";

function makeSkill(name: string, opts: { category?: string; extraHeader?: string; description?: string; favorite?: boolean; alias?: true } = {}): SkillCommand {
  const lines = [`name: ${name}`];
  if (opts.description) lines.push(`description: ${opts.description}`);
  if (opts.category) lines.push(`category: ${opts.category}`);
  if (opts.extraHeader) lines.push(opts.extraHeader);
  return {
    id: `skl_${name}`,
    name,
    description: opts.description ?? `Use ${name}`,
    content: `---\n${lines.join("\n")}\n---\n\n# ${name}\n`,
    scope: "team",
    ownerId: null,
    projectId: null,
    agents: [],
    enabled: true,
    version: 1,
    ...(opts.favorite && { favorite: true }),
    ...(opts.alias && { alias: true }),
  };
}

describe("suggestedSkills", () => {
  it("puts explicitly suggested skills first in rank order, followed by other Getting started skills", () => {
    const library = [
      makeSkill("alpha-story", { category: "Story and pacing" }),
      makeSkill("starter-unranked", { category: "Getting started" }),
      makeSkill("starter-second", { category: "Getting started", extraHeader: "suggested: 2" }),
      makeSkill("starter-first", { category: "Getting started", extraHeader: "suggested: 1" }),
      makeSkill("beta-sound", { category: "Sound" }),
      makeSkill("gamma-picture", { category: "Picture and graphics" }),
    ];
    expect(suggestedSkills(library).map(s => s.name)).toEqual([
      "starter-first",
      "starter-second",
      "starter-unranked",
      "alpha-story",
      "beta-sound",
    ]);
  });

  it("caps suggestions at the default limit of five even when more Getting started skills exist", () => {
    const library = [
      ...Array.from({ length: 5 }, (_, i) =>
        makeSkill(`mainstream-${i + 1}`, { category: "Getting started", extraHeader: `suggested: ${i + 1}` }),
      ),
      makeSkill("extra-starter-a", { category: "Getting started" }),
      makeSkill("extra-starter-b", { category: "Getting started" }),
    ];
    expect(suggestedSkills(library).map(s => s.name)).toEqual([
      "mainstream-1",
      "mainstream-2",
      "mainstream-3",
      "mainstream-4",
      "mainstream-5",
    ]);
  });

  it("honors suggested/starter frontmatter flags and explicit opt-outs", () => {
    const library = [
      makeSkill("a-opt-out", { category: "Getting started", extraHeader: "suggested: false" }),
      makeSkill("b-starter", { category: "Sound", extraHeader: "starter: true" }),
      makeSkill("c-ranked", { category: "Picture and graphics", extraHeader: "suggested: 1" }),
      makeSkill("d-ordinary", { category: "Story and pacing" }),
      makeSkill("e-ordinary", { category: "Delivery" }),
    ];
    expect(suggestedSkills(library, 4).map(s => s.name)).toEqual([
      "c-ranked",
      "b-starter",
      "d-ordinary",
      "e-ordinary",
    ]);
  });

  it("falls back to round-robin across categories, preferring built-in command guides and excluding Examples", () => {
    const library = [
      makeSkill("z-guide", { category: "Story and pacing", extraHeader: "runs: dialogue-pass" }),
      makeSkill("a-story", { category: "Story and pacing" }),
      makeSkill("b-sound", { category: "Sound" }),
      makeSkill("c-picture", { category: "Picture and graphics" }),
      makeSkill("d-example", { category: "Examples" }),
      makeSkill("tighten-pauses-here", { category: "Story and pacing", alias: true }),
    ];
    expect(suggestedSkills(library, 4).map(s => s.name)).toEqual([
      "z-guide",
      "b-sound",
      "c-picture",
      "a-story",
    ]);
  });

  it("humanizes skill slugs for display and honors optional label frontmatter", () => {
    expect(skillDisplayLabel(makeSkill("product-demo"))).toBe("Product demo");
    expect(skillDisplayLabel(makeSkill("short"))).toBe("Short");
    expect(skillDisplayLabel(makeSkill("custom-slug", { extraHeader: "label: Custom Label" }))).toBe("Custom Label");
  });

  it("returns empty when no skills are enabled", () => {
    expect(suggestedSkills([])).toEqual([]);
  });
});
