import { useEffect, useRef, useState } from "react";

/**
 * A turning ring for a row Scarlet is at work on. It is drawn afresh whenever it comes back into view: the macOS
 * window's web view can leave a ring frozen once something hid it (a folded Working list, or the edits column stepping
 * aside in Notes mode) and showed it again, while a ring first drawn in view keeps turning.
 */
export function WorkSpin({ className }: { className: string }) {
  const [take, setTake] = useState(0);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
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
  }, [take]);
  return <span key={take} ref={ref} className={className} aria-hidden="true" />;
}
