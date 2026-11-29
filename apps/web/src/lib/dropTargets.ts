import { appLog } from "./appLog";
import { desktop, type DesktopPlatform } from "./desktop";

interface DropTarget {
  highlight(over: boolean): void;
  drop(paths: string[]): void;
}

export const dropTargets = new WeakMap<Element, DropTarget>();

let fileDragActive = false;
const fileDragListeners = new Set<() => void>();

/** Whether external files are currently being dragged over the window. */
export function isFileDragActive() {
  return fileDragActive;
}

/** Update the window-wide file drag state so all drop zones can show quiet hints while dragging. */
export function setFileDragActive(active: boolean) {
  if (fileDragActive === active) return;
  fileDragActive = active;
  for (const listener of fileDragListeners) listener();
}

export function subscribeFileDrag(listener: () => void) {
  fileDragListeners.add(listener);
  return () => { fileDragListeners.delete(listener); };
}

/** A modal and its backdrop shield any drop zone outside the modal. */
export function fileDropZone(hit: EventTarget | null) {
  if (!(hit instanceof Element)) return null;
  const zone = hit.closest("[data-file-drop]");
  const dialog = hit.closest("dialog");
  return dialog && !dialog.contains(zone) ? null : zone;
}

/** Dispatch one native drop to the most specific visible target. */
export function listenForFileDrops(platform: DesktopPlatform) {
  let active = true;
  let previous: DropTarget | undefined;
  const unlisten = desktop.onDropFiles(event => {
    if (!active) return;
    setFileDragActive(event.type !== "drop" && event.type !== "leave");
    const point = event.type === "leave" ? undefined : event.position;
    // WebView2 reports screen pixels. WebKit passes through AppKit points or GTK widget coordinates.
    const scale = platform === "windows" ? window.devicePixelRatio : 1;
    const hit = point ? document.elementFromPoint(point.x / scale, point.y / scale) : null;
    const element = fileDropZone(hit);
    const target = element ? dropTargets.get(element) : undefined;
    const next = event.type === "drop" ? undefined : target;
    if (previous !== next) {
      previous?.highlight(false);
      next?.highlight(true);
      previous = next;
    }
    if (event.type === "drop" && event.paths.length) {
      appLog("action", "file-drop", { count: event.paths.length, outcome: target ? "accepted" : "no-target" },
        { level: target ? "info" : "warn" });
      target?.drop(event.paths);
    }
  }).catch(() => undefined);
  return () => {
    active = false;
    previous?.highlight(false);
    setFileDragActive(false);
    void unlisten.then(off => off?.()).catch(() => undefined);
  };
}
