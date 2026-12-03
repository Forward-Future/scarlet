import { describe, expect, it } from "vitest";
import { StyleGuideGraphic } from "@scarlet/shared";
import { NEWSROOM_CARD_GRAPHICS } from "./newsroomCardTemplates";

describe("NEWSROOM_CARD_GRAPHICS", () => {
  it("validates every Forward Future template against StyleGuideGraphic and keeps unique ids and names", () => {
    expect(NEWSROOM_CARD_GRAPHICS).toHaveLength(6);
    const ids = new Set<string>();
    const names = new Set<string>();
    for (const g of NEWSROOM_CARD_GRAPHICS) {
      expect(() => StyleGuideGraphic.parse(g)).not.toThrow();
      ids.add(g.id);
      names.add(g.name);
      expect(g.editableText).toBe(true);
      expect(g.width).toBe(1920);
      expect(g.height).toBe(1080);
      expect(g.html).toContain("<!doctype html>");
      expect(g.html).toContain("window.scarletSeek");
      // Uses Forward Future palette tokens and generic system fonts first so headless Chrome never reports missingFonts.
      expect(g.html).toContain("--ff-orange: #FF5033");
      expect(g.html).toContain("--ff-charcoal: #101010");
      expect(g.html).toContain("--ff-light: #FAF8F7");
      expect(g.html).toContain("--ff-sans: system-ui");
      expect(g.html).toContain("--ff-mono: ui-monospace");
    }
    expect(ids.size).toBe(NEWSROOM_CARD_GRAPHICS.length);
    expect(names.size).toBe(NEWSROOM_CARD_GRAPHICS.length);
  });

  it("matches transparent vs opaque canvas polarity to each framing mode", () => {
    const byId = new Map(NEWSROOM_CARD_GRAPHICS.map(g => [g.id, g]));
    expect(byId.get("gfx_ff_rail_tweet")?.hasAlpha).toBe(true);
    expect(byId.get("gfx_ff_rail_tweet")?.html).toContain("background: transparent;");
    expect(byId.get("gfx_ff_full_tweet")?.hasAlpha).toBe(false);
    expect(byId.get("gfx_ff_full_tweet")?.html).toContain("background: var(--ff-charcoal);");
    expect(byId.get("gfx_ff_rail_article")?.hasAlpha).toBe(true);
    expect(byId.get("gfx_ff_full_article")?.hasAlpha).toBe(false);
    expect(byId.get("gfx_ff_split_card")?.hasAlpha).toBe(true);
    expect(byId.get("gfx_ff_split_card")?.placement).toBe("1/3 right split");
    expect(byId.get("gfx_ff_split_card")?.html).toContain("is-split-right");
    expect(byId.get("gfx_ff_split_card")?.html).toContain("ff-ticker-track");
    expect(byId.get("gfx_ff_pip_card")?.hasAlpha).toBe(true);
    expect(byId.get("gfx_ff_pip_card")?.html).not.toContain('id="ff-backdrop"');
  });
});
