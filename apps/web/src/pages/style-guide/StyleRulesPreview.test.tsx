// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { StyleGuideRecord } from "@scarlet/shared";
import { extractStyleRulesSummary, StyleRulesPreview } from "./StyleRulesPreview";

const baseGuide = (overrides: Partial<StyleGuideRecord> = {}): StyleGuideRecord => ({
  id: "sg_1",
  name: "ff-style",
  description: "Bold orange and charcoal.",
  instructions: "",
  isDefault: false,
  assets: [],
  transitions: [],
  graphics: [],
  sounds: [],
  createdAt: "2026-11-30T16:00:00.000Z",
  updatedAt: "2026-11-30T16:00:00.000Z",
  ...overrides,
});

it("extracts title, unique hex swatches, section headings, caption tags, and excerpt from style guide rules", () => {
  const summary = extractStyleRulesSummary(baseGuide({
    captionStyle: { fontFamily: "Object Sans", fontWeight: "bold", color: "#FAF8F7", highlightColor: "#FF5033", uppercase: true },
    instructions: [
      "# Forward Future motion graphics",
      "",
      "## Art direction",
      "Create clear, optimistic **editorial** graphics for technology coverage.",
      "",
      "## Color and contrast",
      "- Core palette: #FF5033, #101010, #FAF8F7, #CCA5FF, #FFA273, #262625, #A2A19B, #9FB8FA, #FDF3BA, #42423F.",
      "- Short hex #abc normalizes too.",
      "",
      "## Typography",
      "- Use Object Sans Bold and Pressura Mono.",
    ].join("\n"),
  }));

  expect(summary.title).toBe("Forward Future motion graphics");
  expect(summary.colors).toEqual(["#FAF8F7", "#FF5033", "#101010", "#CCA5FF", "#FFA273", "#262625", "#A2A19B", "#9FB8FA"]);
  expect(summary.extraColorCount).toBe(3);
  expect(summary.sections).toEqual(["Art direction", "Color and contrast", "Typography"]);
  expect(summary.captionTags).toEqual(["Object Sans", "bold", "Uppercase"]);
  expect(summary.excerpt).toContain("Create clear, optimistic editorial graphics for technology coverage.");
});

it("falls back to @name when instructions have no H1 and wires Render preview and View full rules buttons", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onRenderPreview = vi.fn();
  const onViewRules = vi.fn();
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);

  try {
    await act(async () => {
      root.render(
        <StyleRulesPreview
          guide={baseGuide({ instructions: "Use #FF5033 accents with clean sans-serif titles." })}
          working={false}
          canRender
          onRenderPreview={onRenderPreview}
          onViewRules={onViewRules}
        />,
      );
    });
    expect(el.textContent).toContain("@ff-style");
    expect(el.textContent).toContain("#FF5033");
    const buttons = [...el.querySelectorAll<HTMLButtonElement>("button")];
    await act(async () => buttons.find(b => b.textContent?.includes("Render preview"))!.click());
    await act(async () => buttons.find(b => b.textContent?.includes("View full rules"))!.click());
    expect(onRenderPreview).toHaveBeenCalledOnce();
    expect(onViewRules).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    el.remove();
    vi.unstubAllGlobals();
  }
});
