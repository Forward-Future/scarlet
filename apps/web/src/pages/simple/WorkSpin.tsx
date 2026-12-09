import { useEffect, useRef, useState } from "react";

/**
 * Remounts an animated status element whenever it comes back into view: the macOS window's web view can leave a CSS
 * animation frozen once something hid it (a folded Working list, or the edits column stepping aside in Notes mode) and
 * showed it again, while one first drawn in view keeps animating.
 */
function useVisibilityRemount() {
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
  return { take, ref };
}

/** A turning ring for a moment sub-row Scarlet is at work on. */
export function WorkSpin({ className }: { className: string }) {
  const { take, ref } = useVisibilityRemount();
  return <span key={take} ref={ref} className={className} aria-hidden="true" />;
}

/** A subtle counter-rotating pearlescent swirl drawn over a Working row's thumbnail while Scarlet is actively editing it. */
export function PosterShimmer() {
  const { take, ref } = useVisibilityRemount();
  return <span key={take} ref={ref} className="review-poster-shimmer" aria-hidden="true">
    <span className="review-poster-shimmer-swirl" />
    <span className="review-poster-shimmer-counter" />
    <span className="review-poster-shimmer-rim" />
  </span>;
}
