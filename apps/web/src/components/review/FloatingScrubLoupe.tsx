import type { CSSProperties } from "react";
import { playbackClock } from "../../lib/format";
import { DimMs } from "../ui/primitives";
import { LoupePicture, type LoupeSheet } from "./TimelineRange";

export interface ScrubLens { frame: number; at: number }

/** Frame by frame, one quiet card over the playhead: the exact frame and its time, nothing else. */
export function FloatingScrubLoupe({ lens, last, fps, frameAt, sheet, pictureAspect }: {
  lens: ScrubLens; last: number; fps: number; pictureAspect: number;
  frameAt(time: number, exact?: boolean): string | undefined; sheet?: LoupeSheet;
}) {
  const { frame, at } = lens;
  return <div className="scrub-loupe" data-frame={frame} aria-hidden="true" style={{
    "--lens-aspect": pictureAspect, "--lens-at": `${at}%`,
    "--lens-width": `${Math.min(208, 150 * pictureAspect)}px`,
  } as CSSProperties}>
    <span className="scrub-loupe-picture"><LoupePicture foreground frame={frame} last={last} fps={fps} frameAt={frameAt} sheet={sheet} /></span>
    <span className="scrub-loupe-time"><DimMs text={playbackClock(frame / fps)} /></span>
  </div>;
}
