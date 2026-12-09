// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkingText } from "../../components/ui/WorkingText";
import { PosterShimmer, WorkSpin } from "./WorkSpin";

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

it("draws a moment row's ring afresh when it comes back into view, so it never stays frozen", async () => {
  await act(async () => root.render(<div id="list"><WorkSpin className="simple-pass-spin" /></div>));
  const list = container.querySelector<HTMLElement>("#list")!;
  const first = list.querySelector(".simple-pass-spin")!;
  expect(first.getAttribute("aria-hidden")).toBe("true");

  // A resize while it stays in view keeps the same ring turning.
  await resize();
  expect(list.querySelector(".simple-pass-spin")).toBe(first);

  // Folded away (or the column steps aside for Notes mode), then shown again: a new ring starts turning.
  list.hidden = true;
  await resize();
  expect(list.querySelector(".simple-pass-spin")).toBe(first);
  list.hidden = false;
  await resize();
  const second = list.querySelector(".simple-pass-spin")!;
  expect(second).not.toBe(first);
  expect(list.querySelectorAll(".simple-pass-spin")).toHaveLength(1);
  expect(observers).toHaveLength(1);
  expect(observers[0]!.el).toBe(second);

  // And again the next time.
  list.hidden = true;
  await resize();
  list.hidden = false;
  await resize();
  expect(list.querySelector(".simple-pass-spin")).not.toBe(second);
});

it("draws a Working thumbnail shimmer afresh when it comes back into view, so its animation never stays frozen", async () => {
  await act(async () => root.render(<div id="list"><PosterShimmer /></div>));
  const list = container.querySelector<HTMLElement>("#list")!;
  const first = list.querySelector(".review-poster-shimmer")!;
  expect(first.getAttribute("aria-hidden")).toBe("true");
  expect(first.querySelector(".review-poster-shimmer-swirl")).not.toBeNull();
  expect(first.querySelector(".review-poster-shimmer-counter")).not.toBeNull();
  expect(first.querySelector(".review-poster-shimmer-rim")).not.toBeNull();

  // Resizing while visible keeps the same shimmer running smoothly.
  await resize();
  expect(list.querySelector(".review-poster-shimmer")).toBe(first);

  // Folding Working or switching into Notes mode, then returning: remounts cleanly so WKWebView resumes animating.
  list.hidden = true;
  await resize();
  expect(list.querySelector(".review-poster-shimmer")).toBe(first);
  list.hidden = false;
  await resize();
  const second = list.querySelector(".review-poster-shimmer")!;
  expect(second).not.toBe(first);
  expect(list.querySelectorAll(".review-poster-shimmer")).toHaveLength(1);
  expect(observers).toHaveLength(1);
  expect(observers[0]!.el).toBe(second);

  // And again on subsequent hide/show cycles.
  list.hidden = true;
  await resize();
  list.hidden = false;
  await resize();
  expect(list.querySelector(".review-poster-shimmer")).not.toBe(second);
});

it("draws shimmering WorkingText afresh when it returns to view and leaves inactive text unshimmered", async () => {
  await act(async () => root.render(
    <div id="list">
      <WorkingText active className="review-work-step">Thinking</WorkingText>
      <WorkingText active={false} className="review-work-step">Queued</WorkingText>
    </div>,
  ));
  const list = container.querySelector<HTMLElement>("#list")!;
  const [firstActive, inactive] = [...list.querySelectorAll<HTMLElement>(".review-work-step")];
  expect(firstActive!.className).toBe("review-work-step working-text");
  expect(firstActive!.textContent).toBe("Thinking");
  expect(inactive!.className).toBe("review-work-step");
  expect(inactive!.textContent).toBe("Queued");
  // Only the active shimmering text observes visibility changes.
  expect(observers).toHaveLength(1);
  expect(observers[0]!.el).toBe(firstActive);

  // Resizing while visible keeps the same node animating.
  await resize();
  expect(list.querySelector(".review-work-step.working-text")).toBe(firstActive);

  // Hiding and showing the section remounts the shimmering text so WebKit resumes sweeping.
  list.hidden = true;
  await resize();
  list.hidden = false;
  await resize();
  const secondActive = list.querySelector(".review-work-step.working-text")!;
  expect(secondActive).not.toBe(firstActive);
  expect(secondActive.textContent).toBe("Thinking");
  expect(observers).toHaveLength(1);
  expect(observers[0]!.el).toBe(secondActive);
});
