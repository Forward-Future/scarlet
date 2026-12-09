import { useVisibilityRemount } from "../../lib/uiHooks";

/** A turning ring for a moment sub-row Scarlet is at work on. */
export function WorkSpin({ className }: { className: string }) {
  const { take, ref } = useVisibilityRemount<HTMLSpanElement>();
  return <span key={take} ref={ref} className={className} aria-hidden="true" />;
}

/** A subtle counter-rotating pearlescent swirl drawn over a Working row's thumbnail while Scarlet is actively editing it. */
export function PosterShimmer() {
  const { take, ref } = useVisibilityRemount<HTMLSpanElement>();
  return <span key={take} ref={ref} className="review-poster-shimmer" aria-hidden="true">
    <span className="review-poster-shimmer-swirl" />
    <span className="review-poster-shimmer-counter" />
    <span className="review-poster-shimmer-rim" />
  </span>;
}
