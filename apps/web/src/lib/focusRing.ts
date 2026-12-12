/**
 * The focus ring follows the keyboard, never the app moving focus after a click.
 *
 * WebKit rings a button focused by script unless the last focus came from a click, and on macOS a click on a button
 * doesn't focus it. So a dialog opened with the mouse ringed the first button it focused (Export's Video tab), and so
 * did a trigger a menu handed focus back to. Focus that arrives while the pointer was used last is marked
 * `data-quiet-focus` and wears no ring (index.css) until a key that moves around the page is pressed.
 */

/** Keys that move around the page or press what's focused. In a text field only Tab and Esc leave it. */
const NAVIGATION = new Set(["Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Enter", " "]);
const FIELD_KEYS = new Set(["Tab", "Escape"]);

const editable = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement
    || (el instanceof HTMLInputElement && !["button", "checkbox", "radio", "range", "reset", "submit", "color", "file", "image"].includes(el.type)));

let keyboard = false;
let stop: (() => void) | undefined;

const quiet = (el: EventTarget | null, on: boolean) => {
  if (!(el instanceof HTMLElement)) return;
  if (on) el.dataset.quietFocus = "";
  else delete el.dataset.quietFocus;
};

export function startFocusRing(doc: Document = document): () => void {
  stop?.();
  keyboard = false;
  let seq = 0;
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (!(editable(e.target) ? FIELD_KEYS : NAVIGATION).has(e.key)) return;
    const wasKeyboard = keyboard;
    const wasActive = doc.activeElement;
    const turn = ++seq;
    keyboard = true;
    // After the press is handled: Esc on a row that showed no ring still does what Esc does (focusRingTakesEscape),
    // and neither Esc staying put nor Space taken by playback wakes a quiet focus ring.
    setTimeout(() => {
      if (seq !== turn) return;
      if (e.key === " " && e.defaultPrevented && doc.activeElement === wasActive) {
        keyboard = wasKeyboard;
        return;
      }
      if (e.key === "Escape" && doc.activeElement === wasActive) return;
      quiet(doc.activeElement, false);
    });
  };
  const onPointerDown = (e: PointerEvent) => {
    seq++;
    keyboard = false;
    // A click to place the caret in an already focused field gets no new focusin.
    if (e.target === doc.activeElement && editable(e.target)) quiet(e.target, true);
  };
  const onFocusIn = (e: FocusEvent) => quiet(e.target, !keyboard);
  const onFocusOut = (e: FocusEvent) => quiet(e.target, false);
  doc.addEventListener("keydown", onKeyDown, true);
  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("focusin", onFocusIn, true);
  doc.addEventListener("focusout", onFocusOut, true);
  stop = () => {
    doc.removeEventListener("keydown", onKeyDown, true);
    doc.removeEventListener("pointerdown", onPointerDown, true);
    doc.removeEventListener("focusin", onFocusIn, true);
    doc.removeEventListener("focusout", onFocusOut, true);
    stop = undefined;
  };
  return stop;
}

/** Whether `el` shows the keyboard's focus: `:focus-visible`, and not a focus the app moved after a click. */
export function keyboardFocused(el: Element): boolean {
  if (el instanceof HTMLElement && "quietFocus" in el.dataset) return false;
  try { return el.matches(":focus-visible"); } catch { return el === el.ownerDocument.activeElement; }
}
