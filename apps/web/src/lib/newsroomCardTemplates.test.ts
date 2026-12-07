import { runInNewContext } from "node:vm";
import { cubicBezierAt } from "@scarlet/timeline";
import { describe, expect, it } from "vitest";
import { extractGraphicSlots, instantiateGraphicTemplate, StyleGuideGraphic } from "@scarlet/shared";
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
    expect(byId.get("gfx_ff_rail_tweet")?.html).toContain("is-rail-right");
    expect(byId.get("gfx_ff_rail_tweet")?.html).toContain("rgba(12, 12, 12, 0) 0%");
    expect(byId.get("gfx_ff_rail_tweet")?.html).not.toContain("ff-flute");
    expect(byId.get("gfx_ff_rail_tweet")?.html).not.toContain("ff-seam-prism");
    expect(byId.get("gfx_ff_rail_tweet")?.html).not.toContain("ff-steps");
    expect(byId.get("gfx_ff_rail_tweet")?.html).toContain("ff-ticker-track");
    expect(byId.get("gfx_ff_full_tweet")?.hasAlpha).toBe(false);
    expect(byId.get("gfx_ff_full_tweet")?.html).toContain("background: var(--ff-charcoal);");
    expect(byId.get("gfx_ff_rail_article")?.hasAlpha).toBe(true);
    expect(byId.get("gfx_ff_rail_article")?.html).toContain("is-rail-right");
    expect(byId.get("gfx_ff_full_article")?.hasAlpha).toBe(false);
    expect(byId.get("gfx_ff_split_card")).toBeUndefined();
    expect(byId.get("gfx_ff_pip_card")?.hasAlpha).toBe(true);
    expect(byId.get("gfx_ff_pip_card")?.html).not.toContain('id="ff-backdrop"');
    expect(byId.get("gfx_ff_pip_card")?.html).not.toContain('id="ff-scrim"');
    expect(byId.get("gfx_ff_floating_photo")?.hasAlpha).toBe(true);
    expect(byId.get("gfx_ff_floating_photo")?.html).toContain("background: transparent;");
    expect(byId.get("gfx_ff_floating_photo")?.html).not.toContain('id="ff-scrim"');
    expect(byId.get("gfx_ff_floating_photo")?.html).toContain("ff-photo-frame");
    expect(byId.get("gfx_ff_floating_photo")?.html).toContain("#F2EFEA");
    expect(byId.get("gfx_ff_floating_photo")?.html).toContain('data-slot-src="photo"');
  });

  it("declares reusable data-slot bindings on every card so agents instantiate templates without rewriting HTML", () => {
    const byId = new Map(NEWSROOM_CARD_GRAPHICS.map(g => [g.id, g]));
    for (const g of NEWSROOM_CARD_GRAPHICS) {
      const slots = extractGraphicSlots(g.html!);
      if (g.id === "gfx_ff_floating_photo") {
        expect(slots.map(s => s.name)).toEqual(["photo", "name", "subtitle", "entryDuration", "exitDuration"]);
      } else {
        expect(slots.length).toBeGreaterThanOrEqual(8);
        expect(slots.map(s => s.name)).toContain("tag");
        expect(slots.map(s => s.name)).toContain("highlight");
      }
    }

    const photoCard = byId.get("gfx_ff_floating_photo")!;
    const photoFilled = instantiateGraphicTemplate(photoCard.html!, {
      duration: 6,
      fields: {
        photo: "picture-1/portrait.png",
        name: "Elon Musk",
        subtitle: "",
      },
    });
    expect(photoFilled.unknownFields).toEqual([]);
    expect(photoFilled.html).toContain('data-slot-src="photo" src="picture-1/portrait.png"');
    expect(photoFilled.html).toContain('<div class="ff-photo-name" data-slot="name">Elon Musk</div>');
    expect(photoFilled.html).toContain('<div class="ff-photo-sub" data-slot="subtitle" data-slot-optional style="display:none !important"></div>');
    expect(photoFilled.html).toContain("const DURATION = 6;");
    expect(photoFilled.html).toContain("const EXIT_DUR = 0.75;");

    const article = byId.get("gfx_ff_full_article")!;
    const instantiated = instantiateGraphicTemplate(article.html!, {
      duration: 6,
      title: "CIRG statement",
      fields: {
        ticker: "CIRG.ORG // CRYPTOGRAPHIC RESILIENCE",
        publication: "CIRG.ORG",
        dateline: "NOV 2026 // OFFICIAL STATEMENT",
        tag: "MISSION",
        kicker: "INDEPENDENT CRYPTOGRAPHERS",
        headline: "Cryptography Incident Review Group",
        byline: "",
        excerpt: "A group of cryptographers aiming to review and help navigate cryptanalytic advances.",
        highlight: [
          "We advise on how to disclose a break, communicate with those",
          "affected, and plan for cryptographic resilience.",
        ],
        footerLeft: "CIRG.ORG // FORTHCOMING STATEMENT",
        footerRight: "NOV 2026",
      },
    });
    expect(instantiated.unknownFields).toEqual([]);
    expect(instantiated.html).not.toContain("ff-steps");
    expect(instantiated.html).not.toContain("ff-flute");
    expect(instantiated.html).not.toContain("clip-path: polygon(");
    expect(instantiated.html).toContain("CIRG.ORG // CRYPTOGRAPHIC RESILIENCE");
    expect(instantiated.html).not.toContain("FORWARD FUTURE // SPECIAL REPORT");
    expect(instantiated.html).toContain('<span data-slot="tag">MISSION</span>');
    expect(instantiated.html).toContain('<div class="ff-byline" data-slot="byline" data-slot-optional style="display:none !important"></div>');
    expect(instantiated.html).toContain("const DURATION = 6;");
    expect(instantiated.html).toContain("const EXIT_DUR = 0;");
  });

  it("gives transparent side-rail and floating overlays a smooth default exit while holding full-screen stages to the cut", () => {
    for (const g of NEWSROOM_CARD_GRAPHICS) {
      const expectedDefault = g.hasAlpha ? 0.75 : 0;
      expect(g.html, g.id).toContain(`const EXIT_DUR = ${expectedDefault};`);
      expect(g.html, g.id).not.toContain("const exitDur = 0.30;");
      expect(g.html, g.id).not.toContain("easeInCubic");
      const exitSlot = extractGraphicSlots(g.html!).find(s => s.name === "exitDuration");
      expect(exitSlot, g.id).toEqual({ name: "exitDuration", kind: "number", sample: expectedDefault, optional: true });
    }
    const zeroed = instantiateGraphicTemplate(NEWSROOM_CARD_GRAPHICS[0]!.html!, {
      fields: { exitDuration: 0 },
    });
    expect(zeroed.unknownFields).toEqual([]);
    expect(zeroed.html).toContain("const EXIT_DUR = 0;");
    const customExit = instantiateGraphicTemplate(NEWSROOM_CARD_GRAPHICS[1]!.html!, {
      fields: { exitDuration: 0.45 },
    });
    expect(customExit.unknownFields).toEqual([]);
    expect(customExit.html).toContain("const EXIT_DUR = 0.45;");
  });

  // Exercise the saved page script at arbitrary seek positions, as the graphic renderer does.
  function motion(html: string) {
    const card = { style: { opacity: "", transform: "" } };
    const shade = { style: { opacity: "" }, querySelectorAll: () => [] };
    const window = {} as { scarletSeek(t: number): void };
    const document = {
      querySelectorAll: () => [],
      getElementById: (id: string) => id === "ff-card" ? card : html.includes(`id="${id}"`) ? shade : null,
    };
    runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)![1]!, { window, document });
    return (t: number) => {
      window.scarletSeek(t);
      if (html.includes('id="ff-backdrop"') || html.includes('id="ff-scrim"')) expect(shade.style.opacity).toBe(card.style.opacity);
      return { opacity: Number(card.style.opacity), transform: card.style.transform };
    };
  }

  it("moves each transparent card and any backing together on the camera curve", () => {
    for (const g of NEWSROOM_CARD_GRAPHICS.filter(g => g.hasAlpha)) {
      const seek = motion(g.html!);
      const hold = seek(1);
      expect(hold.opacity).toBe(1);
      expect(seek(g.duration! - 1)).toEqual(hold);
      for (const t of [0, 1 / 30, 0.2, 0.375, 0.6, 0.75]) {
        const progress = cubicBezierAt(0.3, 0, 0.2, 1, t / 0.75);
        expect(seek(t).opacity, g.id).toBeCloseTo(progress, 4);
        expect(seek(g.duration! - 0.75 + t).opacity, g.id).toBeCloseTo(1 - progress, 4);
      }
      expect(seek(0.2).transform).not.toBe(hold.transform);
      expect(seek(g.duration! - 0.4).transform).not.toBe(hold.transform);
      expect(seek(0).transform).toBe(seek(g.duration!).transform);
    }
  });

  it("matches unequal glide lengths, fits short beats, and holds cleanly on hard cuts", () => {
    for (const g of NEWSROOM_CARD_GRAPHICS.filter(g => g.hasAlpha)) {
      const custom = (duration: number, entryDuration: number, exitDuration: number) => {
        const filled = instantiateGraphicTemplate(g.html!, { duration, fields: { entryDuration, exitDuration } });
        expect(filled.unknownFields).toEqual([]);
        return motion(filled.html);
      };
      const seek = custom(6, 1.2, 0.6);
      expect(seek(0.6).opacity).toBeCloseTo(1 - seek(5.7).opacity, 4);
      expect(seek(1.2)).toEqual(seek(5.4));
      const short = custom(0.6, 0.75, 0.75);
      expect(short(0.3).opacity).toBeCloseTo(1);
      const cut = custom(3, 0, 0);
      expect(cut(0).opacity).toBe(1);
      expect(cut(0)).toEqual(cut(3));
    }
  });

  it("includes native X engagement stat counter slots (replies, reposts, likes, views) on every tweet template", () => {
    const byId = new Map(NEWSROOM_CARD_GRAPHICS.map(g => [g.id, g]));
    for (const id of ["gfx_ff_rail_tweet", "gfx_ff_full_tweet", "gfx_ff_pip_card"]) {
      const card = byId.get(id)!;
      const slots = extractGraphicSlots(card.html!);
      for (const name of ["replies", "reposts", "likes", "views"]) {
        expect(slots.find(s => s.name === name)?.optional, `${id}:${name}`).toBe(true);
      }
      const filled = instantiateGraphicTemplate(card.html!, {
        fields: { replies: "3.7K", reposts: "10.4K", likes: "66.3K", views: "16.7M" },
      });
      expect(filled.unknownFields).toEqual([]);
      expect(filled.html).toContain('<span data-slot="likes" data-slot-optional>66.3K</span>');
      expect(filled.html).toContain('<span data-slot="views" data-slot-optional>16.7M</span>');

      const hidden = instantiateGraphicTemplate(card.html!, {
        fields: { replies: "", reposts: "", likes: "", views: "" },
      });
      expect(hidden.html).toContain('<footer class="ff-x-stats" style="display:none !important">');
    }
  });
});
