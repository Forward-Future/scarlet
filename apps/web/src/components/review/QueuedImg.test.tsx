// @vitest-environment happy-dom
import { act, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { QueuedImg, STILL_CONNECTIONS } from "./QueuedImg";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mount() {
  const container = document.createElement("div");
  const root = createRoot(container);
  return {
    container,
    show: (node: ReactNode) => act(() => root.render(node)),
    unmount: () => act(() => root.unmount()),
    requested: () => [...container.querySelectorAll("img")].map(img => img.getAttribute("src")).filter(Boolean),
    finish: (src: string, type: "load" | "error") => act(() => { container.querySelector(`img[src="${src}"]`)!.dispatchEvent(new Event(type)); }),
  };
}
const strip = (urls: string[]) => <div>{urls.map(url => <QueuedImg key={url} src={url} alt="" />)}</div>;

it("loads a strip's stills two at a time, so the window's other requests aren't stuck behind them", () => {
  const urls = Array.from({ length: 6 }, (_, i) => `/frame?i=${i}`);
  const view = mount();
  view.show(strip(urls));
  expect(STILL_CONNECTIONS).toBe(2);
  expect(view.container.querySelectorAll("img")).toHaveLength(6);
  expect(view.requested()).toEqual(urls.slice(0, 2));

  view.finish(urls[0]!, "load");
  expect(view.requested()).toEqual(urls.slice(0, 3));
  view.finish(urls[1]!, "error");
  expect(view.requested()).toEqual(urls.slice(0, 4));

  // The next edit's strip replaces this one: what was loading or waiting gives up its turn.
  const next = Array.from({ length: 3 }, (_, i) => `/frame?next=${i}`);
  view.show(strip(next));
  expect(view.requested()).toEqual(next.slice(0, 2));

  view.unmount();
  const later = mount();
  later.show(strip(urls.slice(4)));
  expect(later.requested()).toEqual(urls.slice(4));
  later.unmount();
});

it("drops the request of a still taken off the page while it loads, and leaves a loaded one alone", () => {
  const urls = ["/frame?a", "/frame?b"];
  const view = mount();
  view.show(strip(urls));
  const [loadingStill, loadedStill] = [...view.container.querySelectorAll("img")];
  // An image off the page goes on loading and holds its connection: only taking its address off ends the request.
  Object.defineProperty(loadingStill, "complete", { configurable: true, value: false });
  Object.defineProperty(loadedStill, "complete", { configurable: true, value: true });
  view.finish(urls[1]!, "load");
  view.show(strip([]));
  expect([loadingStill!.getAttribute("src"), loadedStill!.getAttribute("src")]).toEqual([null, urls[1]]);
  view.unmount();
});

it("loads a still under StrictMode, whose first effect is undone before the picture is asked for", () => {
  const view = mount();
  view.show(<StrictMode>{strip(["/frame?strict"])}</StrictMode>);
  expect(view.requested()).toEqual(["/frame?strict"]);
  view.unmount();
});

it("aborts unfinished cut frames when a new strip takes over or the editor closes", () => {
  const calls: AbortSignal[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((_, init) => {
    calls.push(init!.signal!);
    return new Promise(() => {});
  });
  const view = mount();
  const frames = (version: string) => [1, 2, 3].map(i => `/projects/p/versions/${version}/frame?frame=${i}`);
  try {
    view.show(strip(frames("first")));
    expect(calls.map(c => c.aborted)).toEqual([false, false]);
    expect(view.requested()).toEqual([]);
    view.show(strip(frames("next")));
    expect(calls.map(c => c.aborted)).toEqual([true, true, false, false]);
  } finally {
    view.unmount();
    fetch.mockRestore();
  }
  expect(calls.every(c => c.aborted)).toBe(true);
});
