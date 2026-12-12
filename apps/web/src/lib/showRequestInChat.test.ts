// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { showRequestInChat } from "./showRequestInChat";

let layout: HTMLElement;
beforeEach(() => {
  vi.useFakeTimers();
  layout = document.createElement("main");
  document.body.append(layout);
});
afterEach(() => {
  layout.remove();
  vi.useRealTimers();
});

it("centers and briefly highlights the requested working line, skipping a nested request", () => {
  layout.innerHTML = `<aside id="simple-chat">
    <div data-run="a">
      <div data-run="b"><div class="req-now"></div></div>
      <div class="req-now" id="a-now"></div>
    </div>
  </aside>`;
  const line = layout.querySelector<HTMLElement>("#a-now")!;
  line.scrollIntoView = vi.fn();
  showRequestInChat("a");
  expect(line.scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: "center" }));
  expect(line.hasAttribute("data-flash")).toBe(true);
  vi.runAllTimers();
  expect(line.hasAttribute("data-flash")).toBe(false);
});

it("highlights a revision in Working or its heading when folded", () => {
  layout.innerHTML = `<aside class="review-rail">
    <button type="button" class="review-sec">Working</button>
    <div class="review-sec-body">
      <ol><li data-run="rev"><button>Revise the opening</button></li></ol>
    </div>
  </aside>`;
  const heading = layout.querySelector<HTMLElement>(".review-sec")!;
  const row = layout.querySelector<HTMLElement>('[data-run="rev"]')!;
  heading.scrollIntoView = vi.fn();
  row.scrollIntoView = vi.fn();
  showRequestInChat("rev");
  expect(row.scrollIntoView).toHaveBeenCalledOnce();
  expect(row.hasAttribute("data-flash")).toBe(true);
  layout.querySelector<HTMLElement>(".review-sec-body")!.hidden = true;
  showRequestInChat("rev");
  expect(heading.scrollIntoView).toHaveBeenCalledOnce();
  expect(heading.hasAttribute("data-flash")).toBe(true);
});
