import { PageCovered } from "./pageVisibility";
import { useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { appLog } from "./appLog";
import { dropTargets, isFileDragActive, subscribeFileDrag } from "./dropTargets";
import { roomAbove } from "./titleBar";
import { isComposing, isInEditableElement, isTextEntry, releaseTextField } from "./hotkeys";
import { useUiStore } from "../stores/ui";

/** Measures whether clamped text overflows its box and manages click-to-expand state. */
export function useClippedExpand<T extends HTMLElement = HTMLParagraphElement>(text: string, tolerance = 1, measureKey?: unknown) {
  const ref = useRef<T>(null);
  const [clipped, setClipped] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const measure = () => setClipped(el.scrollHeight > el.clientHeight + tolerance || el.scrollWidth > el.clientWidth + tolerance);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, open, tolerance, measureKey]);
  return { ref, clipped, open, opens: clipped || open, toggle: () => setOpen(v => !v) };
}

/** True when `target` is inside `container` or a portaled popup owned by an expanded control inside it. */
function withinPopover(container: HTMLElement | null, target: Node | null): boolean {
  if (!container || !target) return false;
  if (container.contains(target)) return true;
  for (const opener of container.querySelectorAll<HTMLElement>('[aria-expanded="true"][aria-controls]')) {
    const popupId = opener.getAttribute("aria-controls");
    if (popupId && document.getElementById(popupId)?.contains(target)) return true;
  }
  return false;
}

/** Dismisses a popover on outside pointer/focus or Escape (returning focus to its trigger on Escape). */
export function usePopoverDismiss(
  open: boolean,
  containerRef: RefObject<HTMLElement | null>,
  triggerRef: RefObject<HTMLElement | null>,
  onDismiss: () => void,
) {
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  const covered = useContext(PageCovered);
  useLayoutEffect(() => {
    if (open && covered) dismissRef.current();
  }, [open, covered]);
  useEffect(() => {
    if (!open || covered) return;
    const dismissOutside = (event: Event) => {
      if (!withinPopover(containerRef.current, event.target as Node | null)) dismissRef.current();
    };
    const dismissEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isComposing(event)) return;
      // An expanded child picker (such as PreferenceSelect) consumes this Escape to close its own list first.
      if (containerRef.current?.querySelector('[role="combobox"][aria-expanded="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      dismissRef.current();
      triggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("focusin", dismissOutside);
    document.addEventListener("keydown", dismissEscape, true);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("focusin", dismissOutside);
      document.removeEventListener("keydown", dismissEscape, true);
    };
  }, [open, covered, containerRef, triggerRef]);
}

/** Positions a portal floating note above (or below) its anchor, clamped to 8px viewport margins via rAF. */
export function useFloatingPosition(
  open: boolean,
  anchorRef: RefObject<HTMLElement | null>,
  panelRef: RefObject<HTMLElement | null>,
  opts: { rightOffset?: number; clampTop?: boolean } = {},
) {
  const { rightOffset = 0, clampTop = false } = opts;
  useLayoutEffect(() => {
    if (!open) return;
    let frame = 0;
    const place = () => {
      const anchor = anchorRef.current, panel = panelRef.current;
      if (!anchor || !panel) return;
      const box = anchor.getBoundingClientRect();
      const { offsetHeight: height, offsetWidth: width } = panel;
      const above = box.top - 6 - height;
      const left = Math.max(8, Math.min(box.right + rightOffset - width, window.innerWidth - width - 8));
      const rawTop = roomAbove(above, left) ? above : Math.min(box.bottom + 6, window.innerHeight - height - 8);
      panel.style.top = `${clampTop ? Math.max(8, rawTop) : rawTop}px`;
      panel.style.left = `${left}px`;
      frame = requestAnimationFrame(place);
    };
    place();
    return () => cancelAnimationFrame(frame);
  }, [open, anchorRef, panelRef, rightOffset, clampTop]);
}

/**
 * A press outside the text field that has the caret takes the caret out of it, so Space plays the video again. A
 * control that keeps the caret where it is on purpose says so by preventing its mousedown, as the skills list does.
 */
export function useReleaseFieldOnOutsidePress() {
  useEffect(() => {
    let pressed = false;
    // Captured: a control that stops its press from bubbling still counts.
    const down = (e: PointerEvent) => { pressed = e.isPrimary && e.button === 0 && isTextEntry(document.activeElement); };
    const mouse = (e: MouseEvent) => {
      if (!pressed) return;
      pressed = false;
      if (e.button === 0 && !e.defaultPrevented) releaseTextField(e.target);
    };
    // A press that prevented its pointerdown never sends a mousedown: it lets go as it ends, before its own release runs.
    const up = (e: PointerEvent) => {
      if (!pressed) return;
      pressed = false;
      releaseTextField(e.target);
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("mousedown", mouse);
    window.addEventListener("pointerup", up, true);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("mousedown", mouse);
      window.removeEventListener("pointerup", up, true);
    };
  }, []);
}

/** Run `onReconnect` whenever the engine reconnects while `active` is true. */
export function useOnReconnect(active: boolean, onReconnect: () => void) {
  const ref = useRef(onReconnect);
  ref.current = onReconnect;
  useEffect(() => {
    if (!active) return;
    const run = () => ref.current();
    window.addEventListener("scarlet:reconnected", run);
    return () => window.removeEventListener("scarlet:reconnected", run);
  }, [active]);
}

/**
 * Move focus to `el` from an Escape handler and mark it until blur so a focus ring shows even when scripted focus
 * isn't treated as `:focus-visible`. A click on the control shows no outline.
 */
export function focusFromEscape(el: HTMLElement | null) {
  if (!el) return;
  el.dataset.escFocus = "";
  el.addEventListener("blur", () => { delete el.dataset.escFocus; }, { once: true });
  el.focus();
  if (document.activeElement !== el) delete el.dataset.escFocus;
}

/** Prevents window unload / update restart while `active` is true. */
export function useBeforeUnloadGuard(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const warn = (e: BeforeUnloadEvent) => { appLog("window", "unload-blocked"); e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [active]);
}

/**
 * Esc leaves the page unless a dialog, menu, or text field is using it. Inside an editable field, Esc blurs it first.
 */
export function useEscapeToLeave(onLeave: () => void, overlaySelector = 'dialog[open], [role="menu"]') {
  const leaveRef = useRef(onLeave);
  leaveRef.current = onLeave;
  const covered = useContext(PageCovered);
  useEffect(() => {
    if (covered) return;
    const leave = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isComposing(e) || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (useUiStore.getState().shortcutsOpen || document.querySelector(overlaySelector)) return;
      if (isInEditableElement(e.target)) {
        e.target.blur();
        return;
      }
      e.preventDefault();
      leaveRef.current();
    };
    window.addEventListener("keydown", leave);
    return () => window.removeEventListener("keydown", leave);
  }, [overlaySelector, covered]);
}

/** Whether a page is still open once a request it made ends, so its answer doesn't move an editor who has left. */
export function useStillOpen() {
  const open = useRef(false);
  useLayoutEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);
  return open;
}

/** True while external files are being dragged anywhere over the window. */
export function useFileDragActive() {
  return useSyncExternalStore(subscribeFileDrag, isFileDragActive, isFileDragActive);
}

/** Register the element under the pointer for native file drops. */
export function useFileDropTarget(onPaths: (paths: string[]) => void, enabled = true) {
  const [over, setOver] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const pathsRef = useRef(onPaths);
  pathsRef.current = onPaths;
  const target = useRef({ highlight: setOver, drop: (paths: string[]) => pathsRef.current(paths) });
  // On every draw: a page that opens on Loading or an error draws its zone later.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !enabled) {
      setOver(false);
      return;
    }
    dropTargets.set(el, target.current);
    return () => { dropTargets.delete(el); };
  });
  const dropProps = {
    ref,
    ...(enabled ? { "data-file-drop": "" } : {}),
  };
  return { over: enabled && over, dropProps };
}

const CHAT_SCROLL_CONTAINERS = ".simple-pass-list:not(.is-moment), .simple-edits, .simple-chat";

/** Whether `el` is clipped above or below any scrollable ancestor inside the chat rail. */
export function isClippedInScrollAncestors(el: Element): boolean {
  const box = el.getBoundingClientRect();
  if (box.height === 0) return false;
  for (let parent = el.parentElement; parent; parent = parent.parentElement) {
    if (parent.matches(CHAT_SCROLL_CONTAINERS)) {
      const view = parent.getBoundingClientRect();
      if (view.height > 0 && (box.top < view.top || box.bottom > view.bottom)) return true;
    }
    if (parent.matches(".simple-chat")) break;
  }
  return false;
}

/** Whether two lists hold the very same items in the same order. */
export function sameItems<T>(a: readonly T[], b: readonly T[]) {
  return a === b || (a.length === b.length && a.every((item, i) => item === b[i]));
}

/**
 * `list`, or the list given last time when it holds the very same items in the same order: a list filtered anew on
 * each draw stays the same object while what it holds doesn't change, so what is worked out from it isn't redone.
 */
export function useSameItems<T>(list: T[]): T[] {
  const held = useRef(list);
  if (!sameItems(held.current, list)) held.current = list;
  return held.current;
}

/**
 * Remounts an animated status element whenever it comes back into view: the macOS window's web view can leave a CSS
 * animation frozen once something hid it (a folded Working list, a closed conversation, or the edits column stepping
 * aside in Notes mode) and showed it again, while one first drawn in view keeps animating.
 */
export function useVisibilityRemount<T extends HTMLElement = HTMLElement>(active = true) {
  const [take, setTake] = useState(0);
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (!active || !el || typeof ResizeObserver === "undefined") return;
    // Hidden by anything around it, it has no box; it gets one back when shown again.
    const inView = () => el.getClientRects().length > 0;
    let shown = inView();
    const watch = new ResizeObserver(() => {
      const now = inView();
      if (now && !shown) setTake(t => t + 1);
      shown = now;
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, [active, take]);
  return { take, ref };
}
