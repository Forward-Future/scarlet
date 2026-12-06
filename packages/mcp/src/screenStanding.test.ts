import { expect, it } from "vitest";
import { standingText, type ScreenSpan } from "./screenStanding.js";

const span = (start: number, end: number, text: string, top = 0.5): ScreenSpan => ({ start, end, text, box: [0.1, top, 0.4, top + 0.02] });

it("keeps the lines held on screen a minute in all, once each, in order down the screen where they first show", () => {
  const spans = [
    // An outline beside the browser, scrolled once: each line comes back in a new box.
    span(170, 200, "Visual / pattern interrupt: three results in five weeks", 0.6),
    span(240, 300, "Visual / pattern interrupt: three results in five weeks", 0.3),
    span(170, 260, "The point: attack research just sped up", 0.4),
    // A page read aloud for a few seconds, menus held all along, a misread once.
    span(300, 310, "We strongly support the guidance issued by the government"),
    span(0, 2400, "File Edit", 0.01),
    span(400, 470, "the point attack research just sped up!", 0.4),
  ];
  expect(standingText(spans, 2400).map(l => [l.first, l.seconds, l.text])).toEqual([
    [170, 160, "The point: attack research just sped up"],
    [170, 90, "Visual / pattern interrupt: three results in five weeks"],
  ]);
});

it("asks a tenth of a short range", () => {
  expect(standingText([span(0, 12, "Three results in five weeks")], 100)).toHaveLength(1);
  expect(standingText([span(0, 8, "Three results in five weeks")], 100)).toHaveLength(0);
});
