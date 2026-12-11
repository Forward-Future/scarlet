import type { Render } from "@scarlet/shared";
import { activeDevice } from "./client";
import { useProjectStore } from "../stores/project";

/** Use the matching socket completion immediately. A timeout lets the caller
 * poll when the engine reconnects or an export continues in another project.
 * `onProgress` hears each socket update of the render before it finishes. */
export function renderCompletion(projectId: string, renderId: string, timeout: number, signal: AbortSignal,
  onProgress?: (render: Render) => void, device = activeDevice) {
  return new Promise<Render | undefined>(resolve => {
    if (signal.aborted) { resolve(undefined); return; }
    let previousRender: Render | undefined;
    const read = (initial = false) => {
      const current = useProjectStore.getState().current;
      if (device !== activeDevice || current?.id !== projectId) return;
      const render = current.renders.find(r => r.id === renderId);
      if (render === previousRender) return;
      previousRender = render;
      if (render && (render.state === "done" || render.state === "cancelled" || render.state === "failed")) finish(render);
      else if (render && !initial) onProgress?.(render);
    };
    const off = useProjectStore.subscribe((state, previous) => {
      if (state.current?.renders !== previous.current?.renders) read();
    });
    const stop = () => finish(undefined);
    const timer = window.setTimeout(stop, timeout);
    function finish(render: Render | undefined) {
      window.clearTimeout(timer);
      off();
      signal.removeEventListener("abort", stop);
      resolve(render);
    }
    signal.addEventListener("abort", stop, {once: true});
    // A terminal snapshot can finish the wait immediately. The caller already has the latest polled progress.
    read(true);
  });
}
