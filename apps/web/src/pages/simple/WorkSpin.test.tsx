// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkSpin } from "./WorkSpin";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const observers: { cb: ResizeObserverCallback; el?: Element }[] = [];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  observers.length = 0;
  vi.stubGlobal("ResizeObserver", class {
    entry: { cb: ResizeObserverCallback; el?: Element };
    constructor(cb: ResizeObserverCallback) { this.entry = { cb }; observers.push(this.entry); }
    observe(el: Element) { this.entry.el = el; }
    disconnect() { observers.splice(observers.indexOf(this.entry), 1); }
    unobserve() {}
  });
  // happy-dom lays nothing out: a ring has a box unless something around it is hidden.
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function (this: Element) {
    return (this.closest("[hidden]") ? [] : [{}]) as unknown as DOMRectList;
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const resize = async () => act(async () => { for (const o of [...observers]) o.cb([], o as never); });

it("draws a Working row's ring afresh when it comes back into view, so it never stays frozen", async () => {
  await act(async () => root.render(<div id="list"><WorkSpin className="review-work-spin" /></div>));
  const list = container.querySelector<HTMLElement>("#list")!;
  const first = list.querySelector(".review-work-spin")!;
  expect(first.getAttribute("aria-hidden")).toBe("true");

  // A resize while it stays in view keeps the same ring turning.
  await resize();
  expect(list.querySelector(".review-work-spin")).toBe(first);

  // Folded away (or the column steps aside for Notes mode), then shown again: a new ring starts turning.
  list.hidden = true;
  await resize();
  expect(list.querySelector(".review-work-spin")).toBe(first);
  list.hidden = false;
  await resize();
  const second = list.querySelector(".review-work-spin")!;
  expect(second).not.toBe(first);
  expect(list.querySelectorAll(".review-work-spin")).toHaveLength(1);
  expect(observers).toHaveLength(1);
  expect(observers[0]!.el).toBe(second);

  // And again the next time.
  list.hidden = true;
  await resize();
  list.hidden = false;
  await resize();
  expect(list.querySelector(".review-work-spin")).not.toBe(second);
});
