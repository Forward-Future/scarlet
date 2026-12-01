import { RangeLoupe, type LoupeSheet } from "./TimelineRange";
import type { TimelineDisplayClock } from "../../lib/timelineDisplayClock";

export interface ScrubLens { frame: number; at: number; anchorAt?: number }

/** Frame by frame, the same magnified frame strip as range/edge close-ups: the active frame enlarged in the middle, neighbours stepping down on each side. */
export function FloatingScrubLoupe({ lens, first, last, fps, edges, frameAt, sheet, pictureAspect, containerWidth, displayClock }: {
  lens: ScrubLens; first: number; last: number; fps: number;
  edges?: readonly number[]; pictureAspect: number; containerWidth?: number;
  frameAt(time: number, exact?: boolean): string | undefined; sheet?: LoupeSheet;
  displayClock?: TimelineDisplayClock;
}) {
  const { frame, at, anchorAt } = lens;
  return <RangeLoupe
    className="scrub-loupe"
    role={undefined}
    ariaHidden
    frame={frame}
    time={frame / fps}
    at={anchorAt ?? at}
    fps={fps}
    first={first}
    last={last}
    edges={edges}
    frameAt={frameAt}
    sheet={sheet}
    pictureAspect={pictureAspect}
    containerWidth={containerWidth}
    displayClock={displayClock}
    hint="Drag to move a frame at a time · let go to seek"
  />;
}
