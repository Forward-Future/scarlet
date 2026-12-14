import { useLayoutEffect, useRef, type MouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { usePlayerStore } from "../../stores/player";

/** A quick click still reaches the picture's normal play/pause handler. */
export function useVideoHold(start: (speed: number) => (() => void) | void, source?: string, parked = false) {
  const cancel = useRef<() => void>(undefined);
  const held = useRef(false);
  useLayoutEffect(() => () => cancel.current?.(), [source, parked]);

  function onPointerDown(event: ReactPointerEvent<HTMLElement>) {
    if (parked || !event.isPrimary || event.button !== 0 || event.ctrlKey || cancel.current) return;
    held.current = false;
    const { currentTarget, pointerId } = event;
    const listeners = new AbortController();
    const options = { signal: listeners.signal, capture: true };
    let restore: (() => void) | void;
    const timer = window.setTimeout(() => {
      // Leave ordinary clicks alone, including a press dragged off the picture before release.
      try { currentTarget.setPointerCapture(pointerId); } catch { /* Window listeners still catch release. */ }
      currentTarget.blur();
      held.current = true;
      restore = start(usePlayerStore.getState().speedUpRate);
    }, 300);

    function finish() {
      cancel.current = undefined;
      window.clearTimeout(timer);
      listeners.abort();
      restore?.();
    }
    function release(e: PointerEvent) {
      if (e.pointerId === pointerId) finish();
    }
    cancel.current = finish;
    window.addEventListener("pointerup", release, options);
    window.addEventListener("pointercancel", release, options);
    window.addEventListener("blur", finish, { signal: listeners.signal });
    document.addEventListener("visibilitychange", finish, { signal: listeners.signal });
    currentTarget.addEventListener("lostpointercapture", e => {
      if (e.target === currentTarget && e instanceof PointerEvent) release(e);
    }, options);
  }
  function onClickCapture(event: MouseEvent) {
    // A cancelled pointer may not send a click. Never eat a keyboard activation or the next press.
    if (held.current && event.detail > 0) {
      held.current = false;
      event.stopPropagation();
    }
  }
  return { onPointerDown, onClickCapture };
}
