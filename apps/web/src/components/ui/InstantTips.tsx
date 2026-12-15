import { PageCovered } from "../../lib/pageVisibility";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { keyboardFocused } from "../../lib/focusRing";
import { roomAbove } from "../../lib/titleBar";

/** `el` carries the name (its `title`); `host` is the control the pointer or the keyboard is on, which the note hangs from. */
interface Shown { el: HTMLElement; host: HTMLElement; tip: string }

const CONTROL = 'button, [role="button"], a';

/**
 * Every control named on hover inside `within` shows its name the moment the pointer rests on it or the keyboard reaches
 * it, in the same quiet note as `TipButton`'s, centred over the control (or under it with no room above), instead of
 * the system's tooltip that waits a second. The control's `title` stays its name: it is blank only while the note is
 * up, so the system's own never shows over it (a blank title also keeps an outer title from showing in its place),
 * and comes back as the note goes.
 *
 * A control is a button, a link, a version mark, a source label, a queued request's line, or the one titled face of a button that has no title of its own (a
 * menu's ⋯). The innermost title under the pointer is the one that shows, as the system does it: a part of a button
 * with a hover of its own (a row's amount) keeps the system's, and the button's note steps aside for it. Anything
 * matching `except` is left to the system too, as is everything inside a dialog, which is drawn over the note.
 * The note goes when its control opens a menu.
 */
export function InstantTips({ within, except }: { within: string; except?: string }) {
  const [shown, setShown] = useState<Shown>();
  const note = useRef<HTMLSpanElement>(null);
  const hideRef = useRef<() => void>(() => {});

  const covered = useContext(PageCovered);
  useEffect(() => {
    if (covered) return;
    const named = `${within} :is(${CONTROL}, .edit-version, .queue-next, .review-work-step, .monitor-source)[title], ${within} :is(button, [role="button"]):not([title]) > [title]:only-child`;
    const left = (el: Element) => (except ? el.matches(except) : false) || el.closest("dialog") !== null;
    let current: Shown | undefined;
    let byKeyboard = false;
    // The control whose menu opened under its note: it stays unnamed until the menu has closed.
    let opened: HTMLElement | undefined;
    const hide = () => {
      if (!current) return;
      watch.disconnect();
      // Blank is how the note left it. A title the page has since taken off or changed is the page's.
      if (current.el.getAttribute("title") === "") current.el.setAttribute("title", current.tip);
      current = undefined;
      byKeyboard = false;
      setShown(undefined);
    };
    // The control's own name can change while its note is up (Before's says "Back to After" once pressed): the note
    // follows it, and the title steps aside again. A press that opens the control's menu, and leaves its name as it
    // was, puts the note away: the menu is what the editor reads next.
    const watch = new MutationObserver(records => {
      if (!current) return;
      const tip = current.el.getAttribute("title");
      if (tip === null) { hide(); return; }
      if (tip && tip !== current.tip) {
        current = { ...current, tip };
        setShown(current);
      } else if (records.some(r => r.attributeName === "aria-expanded") && current.host.getAttribute("aria-expanded") === "true") {
        opened = current.host;
        hide();
        return;
      }
      if (tip) current.el.setAttribute("title", "");
    });
    const show = (el: HTMLElement) => {
      if (current?.el === el) return;
      hide();
      const tip = el.getAttribute("title");
      if (!tip) return;
      const host = el.closest<HTMLElement>(CONTROL) ?? el;
      if (opened) {
        if (opened === host && host.getAttribute("aria-expanded") === "true") return;
        opened = undefined;
      }
      el.setAttribute("title", "");
      current = { el, host, tip };
      watch.observe(el, { attributes: true, attributeFilter: host === el ? ["title", "aria-expanded"] : ["title"] });
      if (host !== el) watch.observe(host, { attributes: true, attributeFilter: ["aria-expanded"] });
      setShown(current);
    };
    const over = (e: PointerEvent) => {
      if (e.pointerType === "touch" || !(e.target instanceof Element)) return;
      // The innermost title is the one that shows. While a note is up its own control's is blank, and still the innermost.
      const titled = e.target.closest<HTMLElement>("[title]");
      if (titled && titled === current?.el) return;
      if (titled && titled.matches(named) && !left(titled)) show(titled);
      else if (!byKeyboard) hide();
    };
    const out = (e: PointerEvent) => {
      if (!current || byKeyboard) return;
      if (e.relatedTarget instanceof Node && current.host.contains(e.relatedTarget)) return;
      if (e.target instanceof Node && current.host.contains(e.target)) hide();
    };
    const focusIn = (e: FocusEvent) => {
      if (!(e.target instanceof HTMLElement) || !keyboardFocused(e.target)) return;
      if (current?.host === e.target) { byKeyboard = true; return; }
      const face = e.target.childElementCount === 1 ? e.target.firstElementChild : null;
      const status = e.target.matches(CONTROL) ? e.target.querySelector<HTMLElement>(".review-work-step[title]") : null;
      const el = e.target.matches(named) ? e.target : face instanceof HTMLElement && face.matches(named) ? face
        : status?.matches(named) ? status : null;
      if (!el || left(el)) return;
      show(el);
      byKeyboard = true;
    };
    const focusOut = (e: FocusEvent) => { if (byKeyboard && current?.host === e.target) hide(); };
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
  }, [within, except, covered]);

  useLayoutEffect(() => {
    if (!shown) return;
    let frame = 0;
    const place = () => {
      const panel = note.current;
      // A control that leaves (the card moves on to the next edit) or turns off takes its note with it. So does one
      // whose press opened a dialog, which is drawn over the page and the note.
      const dialog = document.querySelector("dialog[open]:not(.is-non-modal)");
      if (!shown.el.isConnected || !shown.host.isConnected || (shown.host as HTMLButtonElement).disabled || (dialog && !dialog.contains(shown.host))) { hideRef.current(); return; }
      if (panel) {
        const box = shown.host.getBoundingClientRect();
        const { offsetHeight: height, offsetWidth: width } = panel;
        const above = box.top - 6 - height;
        const left = Math.max(8, Math.min(box.left + box.width / 2 - width / 2, window.innerWidth - width - 8));
        panel.style.top = `${roomAbove(above, left) ? above : Math.min(box.bottom + 6, window.innerHeight - height - 8)}px`;
        panel.style.left = `${left}px`;
      }
      frame = requestAnimationFrame(place);
    };
    place();
    return () => cancelAnimationFrame(frame);
  }, [shown]);

  // In full screen only the picture's own part of the page is drawn, so the note goes inside it.
  return shown && !covered ? createPortal(<span ref={note} className="button-tip" aria-hidden>{shown.tip}</span>,
    document.fullscreenElement?.contains(shown.host) ? document.fullscreenElement : document.body) : null;
}
