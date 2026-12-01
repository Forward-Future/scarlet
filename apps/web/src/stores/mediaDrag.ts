import { create } from "zustand";
import type { MediaAsset } from "@scarlet/timeline";
import { appLog } from "../lib/appLog";
import { useAttachmentsStore } from "./attachments";
import { useUiStore } from "./ui";

/** Movement threshold in CSS pixels before a pointer press on a media card becomes a drag. */
const DRAG_THRESHOLD_PX = 6;

/** Interactive controls inside a media card that keep their own click behavior instead of starting a drag. */
const NON_DRAG_SELECTOR = 'button:not(.media-thumb-button), a, input, select, [role="listbox"], [role="option"]';

export interface ActiveMediaDrag {
  projectId: string;
  asset: MediaAsset;
  x: number;
  y: number;
  overTarget: boolean;
}

interface MediaDragStore {
  active: ActiveMediaDrag | null;
  start(projectId: string, asset: MediaAsset, e: Pick<PointerEvent, "button" | "clientX" | "clientY" | "target">): void;
  cancel(): void;
}

let cleanupActive: (() => void) | undefined;

function pointInRect(x: number, y: number, rect: DOMRect) {
  return rect.width > 0 && rect.height > 0 && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

/**
 * True when `(x, y)` lies over an enabled composer/chat drop zone and not over the Media drawer itself
 * (which can overlap part of the workspace on narrower windows) or behind a modal dialog.
 */
export function isPointOverMediaDropTarget(x: number, y: number): boolean {
  if (document.querySelector("dialog[open]:not(.is-non-modal)")) return false;
  for (const drawer of document.querySelectorAll<HTMLElement>("dialog.studio-drawer[open]")) {
    if (pointInRect(x, y, drawer.getBoundingClientRect())) return false;
  }
  for (const el of document.querySelectorAll<HTMLElement>("[data-media-drop]")) {
    if (el.getAttribute("data-media-drop") === "disabled") continue;
    if (pointInRect(x, y, el.getBoundingClientRect())) return true;
  }
  return false;
}

/** Absorb the single synthetic click that fires right after releasing a drag, so cards don't open Notes mode. */
function suppressNextClick() {
  const stop = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    window.removeEventListener("click", stop, true);
  };
  window.addEventListener("click", stop, true);
  setTimeout(() => window.removeEventListener("click", stop, true), 0);
}

/**
 * Pointer-based drag coordinator for dragging project media assets from the Media shelf into the message box.
 * Uses Pointer Events rather than HTML5 Drag and Drop because Tauri's native OS file drop (`dragDropEnabled: true`)
 * intercepts HTML5 drags on macOS WKWebView and Windows WebView2.
 */
export const useMediaDragStore = create<MediaDragStore>(set => {
  const clearDom = () => {
    document.documentElement.removeAttribute("data-media-dragging");
  };

  return {
    active: null,
    cancel: () => {
      cleanupActive?.();
      cleanupActive = undefined;
      clearDom();
      set({ active: null });
    },
    start: (projectId, asset, e) => {
      if (e.button !== 0 || asset.status === "failed") return;
      if (e.target instanceof Element && e.target.closest(NON_DRAG_SELECTOR)) return;

      cleanupActive?.();
      const startX = e.clientX;
      const startY = e.clientY;
      let dragging = false;

      const teardown = () => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onCancel, true);
        window.removeEventListener("blur", onCancel);
        window.removeEventListener("keydown", onKeyDown, true);
        if (cleanupActive === teardown) cleanupActive = undefined;
        clearDom();
        set({ active: null });
      };

      const onMove = (ev: PointerEvent) => {
        if (!dragging) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD_PX) return;
          dragging = true;
          window.getSelection()?.removeAllRanges();
          document.documentElement.setAttribute("data-media-dragging", "");
        }
        const overTarget = isPointOverMediaDropTarget(ev.clientX, ev.clientY);
        set({ active: { projectId, asset, x: ev.clientX, y: ev.clientY, overTarget } });
      };

      const onUp = (ev: PointerEvent) => {
        const wasDragging = dragging;
        teardown();
        if (!wasDragging) return;
        suppressNextClick();
        if (!isPointOverMediaDropTarget(ev.clientX, ev.clientY)) return;
        const added = useAttachmentsStore.getState().addMedia(projectId, asset.id);
        useUiStore.getState().focusComposer();
        appLog("action", "attach-media", { project: projectId, kind: asset.kind, duplicate: added ? undefined : true });
      };

      const onCancel = () => {
        const wasDragging = dragging;
        teardown();
        if (wasDragging) suppressNextClick();
      };

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key !== "Escape") return;
        if (dragging) {
          ev.preventDefault();
          ev.stopPropagation();
        }
        onCancel();
      };

      cleanupActive = teardown;
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onCancel, true);
      window.addEventListener("blur", onCancel);
      window.addEventListener("keydown", onKeyDown, true);
    },
  };
});
