// @vitest-environment happy-dom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useArrivingRows, useLeavingRows } from "./lowRiskFold";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const realAnimate = Element.prototype.animate;
let frames: FrameRequestCallback[];

/** Each element sits where its `data-top` and `data-height` say (28 px tall at the top by default). */
function placeByData() {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const el = this as HTMLElement;
    const top = Number(el.dataset?.top ?? 0), height = Number(el.dataset?.height ?? 28);
    return { x: 0, y: top, left: 0, top, right: 320, bottom: top + height, width: 320, height, toJSON: () => ({}) } as DOMRect;
  });
}

/** Animations that finish when the test says, or fail as a cancelled one does. */
function stubAnimate() {
  const made: { el: Element; keyframes: Keyframe[]; options: KeyframeAnimationOptions; cancel: ReturnType<typeof vi.fn>; finish: () => void; fail: () => void }[] = [];
  const animate = vi.fn(function (this: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
    let finish!: () => void, fail!: () => void;
    const finished = new Promise<void>((resolve, reject) => { finish = resolve; fail = () => reject(new DOMException("cancelled", "AbortError")); });
    const cancel = vi.fn();
    made.push({ el: this, keyframes, options, cancel, finish, fail });
    return { finished, cancel } as unknown as Animation;
  });
  Element.prototype.animate = animate as unknown as Element["animate"];
  return { animate, made, finishAll: () => { for (const a of made) a.finish(); } };
}

function reduceMotion() {
  vi.spyOn(window, "matchMedia").mockImplementation(query => ({ matches: query.includes("reduce"), media: query, onchange: null,
    addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false }) as MediaQueryList);
}

const render = async (ui: React.ReactNode) => { await act(async () => { root.render(ui); }); };
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  placeByData();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Element.prototype.animate = realAnimate;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("useLeavingRows", () => {
  function Leaving({ rows }: { rows: { id: string; leaving: boolean; sep?: boolean }[] }) {
    const host = useRef<HTMLUListElement>(null);
    useLeavingRows(host);
    return (
      <ul ref={host}>
        {rows.map(r => r.sep
          ? <li key={r.id} id={r.id} role="separator" className={`review-tier-sep${r.leaving ? " is-leaving" : ""}`} data-height="12" style={{ marginTop: "8px", marginBottom: "4px", paddingTop: "2px" }} />
          : <li key={r.id} id={r.id} className={r.leaving ? "is-leaving" : undefined} data-height="40">{r.id}</li>)}
      </ul>
    );
  }
  const row = (id: string) => container.querySelector<HTMLElement>(`#${id}`)!;

  it("folds a leaving row's room away once, and gives it its height back if it stays after all", async () => {
    const { made } = stubAnimate();
    await render(<Leaving rows={[{ id: "a", leaving: true }, { id: "b", leaving: false }]} />);
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ el: row("a"), keyframes: [{ height: "40px" }, { height: "0px" }], options: { duration: 260, fill: "forwards" } });
    expect(row("a").dataset.closing).toBe("");
    expect(row("a").style.overflowY).toBe("clip");

    // Another render while it still leaves doesn't start it again.
    await render(<Leaving rows={[{ id: "a", leaving: true }, { id: "b", leaving: false }]} />);
    expect(made).toHaveLength(1);
    expect(made[0]!.cancel).not.toHaveBeenCalled();

    await render(<Leaving rows={[{ id: "a", leaving: false }, { id: "b", leaving: false }]} />);
    expect(made[0]!.cancel).toHaveBeenCalledOnce();
    expect(row("a").dataset.closing).toBeUndefined();
    expect(row("a").style.overflowY).toBe("");
  });

  it("folds the Safe edits divider with its margins, and forgets a row that has gone", async () => {
    const { made } = stubAnimate();
    await render(<Leaving rows={[{ id: "sep", leaving: true, sep: true }, { id: "a", leaving: true }]} />);
    expect(made[0]!.keyframes).toEqual([
      { height: "12px", marginTop: "8px", marginBottom: "4px", paddingTop: "2px" },
      { height: "0px", marginTop: "0px", marginBottom: "0px", paddingTop: "0px" },
    ]);
    made[1]!.fail();
    await render(<Leaving rows={[{ id: "sep", leaving: true, sep: true }]} />);
    expect(made[1]!.cancel).toHaveBeenCalledOnce();
    expect(made[0]!.cancel).not.toHaveBeenCalled();
  });

  it("lets a row leave at once with motion reduced", async () => {
    reduceMotion();
    const { animate } = stubAnimate();
    await render(<Leaving rows={[{ id: "a", leaving: true }]} />);
    expect(animate).not.toHaveBeenCalled();
    expect(row("a").dataset.closing).toBeUndefined();
  });
});

describe("useArrivingRows", () => {
  function Arriving({ rows }: { rows: { id: string; arriving: boolean; height?: number; bare?: boolean }[] }) {
    const host = useRef<HTMLUListElement>(null);
    useArrivingRows(host);
    return (
      <ul ref={host}>
        {rows.map(r => (
          <li key={r.id} id={r.id} className={r.arriving ? "is-arriving" : undefined} data-height={r.height ?? 36}>
            {!r.bare && <button type="button">{r.id}</button>}
          </li>
        ))}
      </ul>
    );
  }
  const row = (id: string) => container.querySelector<HTMLElement>(`#${id}`)!;

  it("opens an arriving row into place with its words rising and a brief wash, then lets it be its own height", async () => {
    const { made } = stubAnimate();
    await render(<Arriving rows={[{ id: "a", arriving: true }, { id: "flat", arriving: true, height: 0 }, { id: "b", arriving: false }]} />);
    expect(made.map(a => a.el)).toEqual([row("a"), row("a").firstElementChild, row("a").firstElementChild]);
    expect(made[0]!.keyframes).toEqual([{ height: "0px" }, { height: "36px" }]);
    expect(made[2]!.options).toMatchObject({ duration: 650, delay: 120 });
    expect(row("a").dataset.arrived).toBe("");
    expect(row("flat").dataset.arrived).toBeUndefined();
    expect(row("a").style.overflowY).toBe("clip");
    made[0]!.finish();
    await flush();
    expect(row("a").style.overflowY).toBe("");
  });

  it("cancels the arrival of a row that settles or goes before it finishes", async () => {
    const { made } = stubAnimate();
    await render(<Arriving rows={[{ id: "a", arriving: true }, { id: "bare", arriving: true, bare: true }]} />);
    expect(made).toHaveLength(4);
    made[0]!.fail();
    await render(<Arriving rows={[{ id: "a", arriving: true }, { id: "bare", arriving: true, bare: true }]} />);
    expect(made).toHaveLength(4);
    await render(<Arriving rows={[{ id: "a", arriving: false }]} />);
    expect(made.every(a => a.cancel.mock.calls.length === 1)).toBe(true);
    expect(row("a").dataset.arrived).toBeUndefined();
    expect(row("a").style.overflowY).toBe("");
  });

  it("puts an arriving row straight in place with motion reduced", async () => {
    reduceMotion();
    const { animate } = stubAnimate();
    await render(<Arriving rows={[{ id: "a", arriving: true }]} />);
    expect(animate).not.toHaveBeenCalled();
  });
});
