import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

interface Shown { el: HTMLElement; tip: string }

/**
 * Every button named on hover inside `within` shows its name the moment the pointer rests on it or the keyboard reaches
 * it, in the same quiet note as `TipButton`'s, centred over the button (or under it with no room above), instead of
 * the system's tooltip that waits a second. The button's `title` stays its name: it steps aside only while the note is
 * up, so the system's own never shows over it, and comes back as the note goes.
 */
export function InstantTips({ within }: { within: string }) {
  const [shown, setShown] = useState<Shown>();
  const note = useRef<HTMLSpanElement>(null);
  const hideRef = useRef<() => void>(() => {});

  useEffect(() => {
    const named = `${within} :is(button, [role="button"])[title]`;
    let current: Shown | undefined;
    let byKeyboard = false;
    // The button's own name can change while its note is up (Before's says "Back to After" once pressed): the note
    // follows it, and the title steps aside again.
    const watch = new MutationObserver(() => {
      if (!current) return;
      const tip = current.el.getAttribute("title");
      if (tip === null) return;
      current.el.removeAttribute("title");
      if (tip && tip !== current.tip) { current = { el: current.el, tip }; setShown(current); }
    });
    const hide = () => {
      if (!current) return;
      watch.disconnect();
      if (!current.el.hasAttribute("title")) current.el.setAttribute("title", current.tip);
      current = undefined;
      byKeyboard = false;
      setShown(undefined);
    };
    const show = (el: HTMLElement) => {
      if (current?.el === el) return;
      hide();
      const tip = el.getAttribute("title");
      if (!tip) return;
      el.removeAttribute("title");
      current = { el, tip };
      watch.observe(el, { attributes: true, attributeFilter: ["title"] });
      setShown(current);
    };
    const over = (e: PointerEvent) => {
      if (e.pointerType === "touch" || !(e.target instanceof Element)) return;
      if (current?.el.contains(e.target)) return;
      const el = e.target.closest<HTMLElement>(named);
      if (el) show(el);
    };
    const out = (e: PointerEvent) => {
      if (!current || byKeyboard) return;
      if (e.relatedTarget instanceof Node && current.el.contains(e.relatedTarget)) return;
      if (e.target instanceof Node && current.el.contains(e.target)) hide();
    };
    const focusIn = (e: FocusEvent) => {
      if (!(e.target instanceof HTMLElement) || !e.target.matches(":focus-visible")) return;
      if (current?.el !== e.target && !e.target.matches(named)) return;
      show(e.target);
      byKeyboard = true;
    };
    const focusOut = (e: FocusEvent) => { if (byKeyboard && current?.el === e.target) hide(); };
    hideRef.current = hide;
    document.addEventListener("pointerover", over);
    document.addEventListener("pointerout", out);
    document.addEventListener("focusin", focusIn);
    document.addEventListener("focusout", focusOut);
    return () => {
      document.removeEventListener("pointerover", over);
      document.removeEventListener("pointerout", out);
      document.removeEventListener("focusin", focusIn);
      document.removeEventListener("focusout", focusOut);
      hide();
    };
  }, [within]);

  useLayoutEffect(() => {
    if (!shown) return;
    let frame = 0;
    const place = () => {
      const panel = note.current;
      // A button that leaves (the card moves on to the next edit) or turns off takes its note with it.
      if (!shown.el.isConnected || (shown.el as HTMLButtonElement).disabled) { hideRef.current(); return; }
      if (panel) {
        const box = shown.el.getBoundingClientRect();
        const { offsetHeight: height, offsetWidth: width } = panel;
        const above = box.top - 6 - height;
        panel.style.top = `${above >= 8 ? above : Math.min(box.bottom + 6, window.innerHeight - height - 8)}px`;
        panel.style.left = `${Math.max(8, Math.min(box.left + box.width / 2 - width / 2, window.innerWidth - width - 8))}px`;
      }
      frame = requestAnimationFrame(place);
    };
    place();
    return () => cancelAnimationFrame(frame);
  }, [shown]);

  return shown ? createPortal(<span ref={note} className="button-tip" aria-hidden>{shown.tip}</span>, document.body) : null;
}
