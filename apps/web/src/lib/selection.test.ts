// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { SELECTABLE, startSelectionRelease } from "./selection";

function choose(el: Element) {
  const range = document.createRange();
  range.selectNodeContents(el);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);
}
function press(el: Element, init: PointerEventInit = {}) {
  const Pointer = (globalThis.PointerEvent ?? MouseEvent) as typeof MouseEvent;
  el.dispatchEvent(new Pointer("pointerdown", { bubbles: true, button: 0, ...init }));
}

describe("selection release", () => {
  let stop: () => void = () => {};
  afterEach(() => { stop(); document.body.innerHTML = ""; document.getSelection()?.removeAllRanges(); });

  it("lets a highlight in the chat go when the editor presses the interface elsewhere", () => {
    document.body.innerHTML = `<p class="said">Took out the long pause.</p><button>Keep</button>`;
    stop = startSelectionRelease();
    choose(document.querySelector(".said")!);
    press(document.querySelector("button")!);
    expect(document.getSelection()!.isCollapsed).toBe(true);
  });

  it("keeps it for a press on words that can be highlighted, and for a right-click", () => {
    document.body.innerHTML = `<p class="said"><span>Took out</span> the long pause.</p><div class="row">0:42</div>`;
    stop = startSelectionRelease();
    choose(document.querySelector(".said")!);
    press(document.querySelector(".said span")!);
    expect(document.getSelection()!.toString()).toContain("Took out");
    press(document.querySelector(".row")!, { button: 2 });
    expect(document.getSelection()!.toString()).toContain("Took out");
  });

  it("leaves text chosen in the message box alone", () => {
    document.body.innerHTML = `<textarea>Cut the intro</textarea><p class="said">Done.</p><button>Send</button>`;
    stop = startSelectionRelease();
    document.querySelector("textarea")!.focus();
    choose(document.querySelector(".said")!);
    press(document.querySelector("button")!);
    expect(document.getSelection()!.isCollapsed).toBe(false);
  });

  it("matches the words index.css lets the editor highlight", () => {
    const css = readFileSync(`${import.meta.dirname}/../index.css`, "utf8").replace(/\s+/g, " ");
    expect(css).toMatch(/body \{ user-select: none; -webkit-user-select: none; \}/);
    expect(css).toContain(`:is(${SELECTABLE}) { user-select: text; -webkit-user-select: text; }`);
  });
});
