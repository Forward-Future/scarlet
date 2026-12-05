// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useRevisionMotion } from "./useRevisionMotion";

const key = "request:edit/2";
function Rail({ sending }: { sending?: string }) {
  const capture = useRevisionMotion(sending);
  const row = <li data-revision-key={key} data-working={sending ? "pending" : undefined}>
    <button className="simple-edit" onClick={() => capture(key)}>wrap</button>
  </li>;
  return <aside id="simple-review-rail">
    <div className="review-rail-foot">
      <div className="review-sec-body" aria-label="Working" hidden={!sending}><ol>{sending && row}</ol></div>
      <div className="review-sec-body" aria-label="Done">
        <button className="conversation-row">Previous request</button>
        <ol><li data-revision-key="other" />{!sending && row}</ol>
      </div>
    </div>
  </aside>;
}

it.each(["visible", "reduced", "distant", "another edit", "interrupted", "large shift", "scrollable"])("moves only the submitted revision into Working (%s)", async mode => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: mode === "reduced" } as MediaQueryList);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const working = !!document.querySelector("[data-working]");
    if (this.classList.contains("conversation-row")) {
      const shift = mode === "large shift" ? 102 : 48;
      return new DOMRect(0, working ? 240 + shift : 240, 400, 48);
    }
    if (this.dataset.revisionKey === "other") return new DOMRect(0, working ? 340 : 292, 400, 48);
    if (this.dataset.revisionKey === key) return new DOMRect(0, working ? 150 : mode === "distant" ? 700 : 390, 400, 48);
    return new DOMRect(0, 0, 400, 900);
  });
  const real = Element.prototype.animate;
  const animate = vi.fn(() => ({ cancel: vi.fn() } as unknown as Animation));
  Element.prototype.animate = animate;
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const show = (sending?: string) => act(async () => root.render(<Rail sending={sending} />));
  try {
    await show();
    const done = el.querySelector<HTMLElement>('[aria-label="Done"]')!;
    if (mode === "scrollable") Object.defineProperty(done, "scrollHeight", { value: 300 });
    el.querySelector<HTMLButtonElement>("button.simple-edit")!.click();
    await show(mode === "another edit" ? "other" : key);
    const working = el.querySelector<HTMLElement>('[aria-label="Working"]')!;
    expect(working.querySelector("button")!.textContent).toBe("wrap");
    expect(el.querySelectorAll("button.simple-edit")).toHaveLength(1);
    if (mode === "large shift" || mode === "scrollable") {
      // Even the row that moved only 48 px must stay put if its neighbor moved 102 px.
      expect(animate.mock.contexts).toEqual([working.querySelector("li"), working.querySelector("button")]);
      expect(done.style.overflow).toBe("");
      (animate.mock.results[0]!.value as Animation).onfinish?.({} as AnimationPlaybackEvent);
    } else if (mode === "visible" || mode === "interrupted") {
      expect(animate.mock.contexts).toContain(done.querySelector(".conversation-row"));
      expect(animate.mock.contexts[0]).toBe(working.querySelector("li"));
      expect(animate).toHaveBeenCalledWith([{ transform: "translateY(240px)" }, { transform: "none" }], expect.objectContaining({ duration: 330 }));
      expect(animate).toHaveBeenCalledWith([{ transform: "translateY(-48px)" }, { transform: "none" }], expect.anything());
      expect(working.style.overflow).toBe("visible");
      const motion = animate.mock.results[0]!.value as Animation;
      if (mode === "interrupted") {
        el.querySelector<HTMLButtonElement>("button.simple-edit")!.click();
        expect(motion.cancel).toHaveBeenCalledOnce();
      } else motion.onfinish!.call(motion, {} as AnimationPlaybackEvent);
    } else expect(animate).not.toHaveBeenCalled();
    expect(working.style.overflow).toBe("");
  } finally {
    await act(async () => root.unmount());
    el.remove();
    Element.prototype.animate = real;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
