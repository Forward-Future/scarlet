/** Words the editor can highlight and copy; the rest of the interface never highlights (`index.css`). */
const FIELDS = 'input, textarea, [contenteditable]:not([contenteditable="false"])';
export const SELECTABLE = `${FIELDS}, .said, .req-say, code, pre, .select-text`;

/**
 * A highlight left in the chat doesn't linger while the editor goes on working elsewhere: a press anywhere that can't
 * be highlighted lets it go, as a native app does. A press on words that can be (to start a new highlight, or to
 * extend one with Shift) and a right-click (Copy) keep it.
 */
export function startSelectionRelease(doc: Document = document) {
  const release = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const selection = doc.getSelection();
    if (!selection || selection.isCollapsed) return;
    // Text chosen in the message box (or any field) is the field's own: its caret stays where it is.
    if (doc.activeElement?.matches(FIELDS)) return;
    const target = e.target instanceof Element ? e.target : e.target instanceof Node ? e.target.parentElement : null;
    // The floating Quote action needs the selected words until its click completes.
    if (target?.closest(SELECTABLE) || target?.closest("[data-quote-selection]")) return;
    selection.removeAllRanges();
  };
  doc.addEventListener("pointerdown", release, true);
  return () => doc.removeEventListener("pointerdown", release, true);
}
