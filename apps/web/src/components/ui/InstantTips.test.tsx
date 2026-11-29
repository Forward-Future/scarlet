// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { InstantTips } from "./InstantTips";

let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.replaceChildren(); });

function Card() {
  const [before, setBefore] = useState(false);
  return <>
    <section className="edit-card">
      <button type="button" title={before ? "Back to After (\\)" : "Play Before (\\)"} onClick={() => setBefore(b => !b)}><span>Before</span></button>
      <button type="button" title="Keep (K)">Keep</button>
      <button type="button" disabled title="Reject edit (X)">×</button>
    </section>
    <button type="button" className="outside" title="Elsewhere">Elsewhere</button>
    <InstantTips within=".edit-card" />
  </>;
}

const tip = () => document.querySelector(".button-tip")?.textContent ?? null;
const over = (el: Element, related: Element | null = null) => act(() => { el.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse", relatedTarget: related })); });
const out = (el: Element, related: Element | null = null) => act(() => { el.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", relatedTarget: related })); });

it("names a card's button the moment the pointer rests on it, without the system's tooltip, and gives its title back after", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(<Card />));
  const [side, keep] = [...document.querySelectorAll<HTMLButtonElement>(".edit-card button")] as [HTMLButtonElement, HTMLButtonElement];

  over(keep);
  expect(tip()).toBe("Keep (K)");
  // While its note is up the button has no title, so the system's slow tooltip can't show over it.
  expect(keep.hasAttribute("title")).toBe(false);
  out(keep, document.body);
  expect([tip(), keep.title]).toEqual([null, "Keep (K)"]);

  // Moving onto a word inside the button keeps the note; the note follows the button's name when a press changes it.
  over(side.querySelector("span")!);
  expect(tip()).toBe("Play Before (\\)");
  out(side.querySelector("span")!, side);
  expect(tip()).toBe("Play Before (\\)");
  await act(async () => side.click());
  expect([tip(), side.hasAttribute("title")]).toEqual(["Back to After (\\)", false]);
  out(side, keep);
  over(keep, side);
  expect([tip(), side.title]).toEqual(["Keep (K)", "Back to After (\\)"]);
});

it("leaves buttons outside the card to the system", () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root!.render(<Card />));
  over(document.querySelector(".outside")!);
  expect(tip()).toBeNull();
  expect(document.querySelector<HTMLButtonElement>(".outside")!.title).toBe("Elsewhere");
});
