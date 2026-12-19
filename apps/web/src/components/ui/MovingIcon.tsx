import { useLayoutEffect, useRef } from "react";
import { canMove } from "../../lib/motion";
import { iconPaths, type IconName } from "./primitives";

/** One line of an icon on its way: `part` is how much of it is drawn, from its start. */
export interface Stroke { d: string; part?: number; fill?: boolean; width?: number }

const mix = (from: number, to: number, k: number) => Number((from + (to - from) * k).toFixed(3));
const clamp = (k: number) => Math.min(1, Math.max(0, k));

/** Play at 0, pause at 1: each half of the triangle narrows into one of the bars. */
export function playPauseStrokes(k: number): Stroke[] {
  const halves = [
    { play: [[4, 2.5], [8.55, 5.28], [8.55, 10.72], [4, 13.5]], bar: 4 },
    { play: [[8.5, 5.25], [13, 8], [13, 8], [8.5, 10.75]], bar: 12 },
  ];
  return halves.map(({ play, bar }) => ({
    d: `M${play.map(([x, y], i) => `${mix(x!, bar, k)} ${mix(y!, i < 2 ? 3 : 13, k)}`).join("L")}z`,
    fill: true, width: mix(0, 2.4, k),
  }));
}

/** Sound at 0, muted at 1. The waves are gone before the × starts, so the two never cross, whichever way it goes. */
export function soundStrokes(k: number): Stroke[] {
  const waves = 1 - clamp(k * 2), cross = clamp(k * 2 - 1);
  return [
    { d: "M2 6v4h2.5L8 13V3L4.5 6z" },
    { d: "M10.5 6a3 3 0 0 1 0 4", part: waves },
    { d: "M12.5 4a6 6 0 0 1 0 8", part: waves },
    { d: "M10.75 6.25l3.5 3.5", part: cross },
    { d: "M14.25 6.25l-3.5 3.5", part: cross },
  ];
}

/** Full screen at 0, exit at 1: the four corners fold inward. */
export function fullscreenStrokes(k: number): Stroke[] {
  const near = mix(2, 6, k), far = mix(14, 10, k);
  return [{ d: `M6 2L${near} ${near}L2 6M10 2L${far} ${near}L14 6M2 10L${near} ${far}L6 14M10 14L${far} ${far}L14 10` }];
}

function paint(group: SVGGElement, strokes: Stroke[]) {
  while (group.childNodes.length < strokes.length) {
    group.append(document.createElementNS("http://www.w3.org/2000/svg", "path"));
  }
  strokes.forEach(({ d, part, fill, width }, i) => {
    const path = group.childNodes[i] as SVGPathElement;
    // A round cap would leave a dot where a line has no length yet.
    path.setAttribute("d", part !== undefined && part < .02 ? "" : d);
    if (fill) path.setAttribute("fill", "currentColor");
    if (width !== undefined) path.setAttribute("stroke-width", String(width));
    if (part !== undefined) {
      path.setAttribute("pathLength", "1");
      path.setAttribute("stroke-dasharray", `${part} 2`);
    }
  });
}

/**
 * A button's icon that moves between its two states. At rest it is the plain icon, and the state shows at once in the
 * button's name; only the picture takes a moment. The path is drawn frame by frame because WebKit can't move one in CSS.
 */
function MovingIcon({ on, icons, strokes, duration, size }: {
  on: boolean; icons: [off: IconName, on: IconName]; strokes(k: number): Stroke[]; duration: number; size: number;
}) {
  const rest = useRef<SVGGElement>(null);
  const moving = useRef<SVGGElement>(null);
  const at = useRef(on ? 1 : 0);
  useLayoutEffect(() => {
    const to = on ? 1 : 0;
    const from = at.current;
    const still = rest.current, group = moving.current;
    if (from === to || !still || !group) return;
    if (!canMove()) { at.current = to; return; }
    let frame = 0, start: number | undefined;
    const settle = () => { group.replaceChildren(); still.style.display = ""; };
    const step = (now: number) => {
      start ??= now;
      const t = clamp((now - start) / duration);
      at.current = from + (to - from) * (1 - (1 - t) ** 3);
      if (t === 1) return settle();
      paint(group, strokes(at.current));
      frame = requestAnimationFrame(step);
    };
    still.style.display = "none";
    paint(group, strokes(from));
    frame = requestAnimationFrame(step);
    return () => { cancelAnimationFrame(frame); settle(); };
  }, [on, strokes, duration]);
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <g ref={rest}>{iconPaths[icons[on ? 1 : 0]]}</g>
      <g ref={moving} />
    </svg>
  );
}

export function PlayPauseIcon({ playing, size = 15 }: { playing: boolean; size?: number }) {
  return <MovingIcon on={playing} icons={["play", "pause"]} strokes={playPauseStrokes} duration={200} size={size} />;
}

export function SoundIcon({ muted, size = 15 }: { muted: boolean; size?: number }) {
  return <MovingIcon on={muted} icons={["sound", "sound-off"]} strokes={soundStrokes} duration={260} size={size} />;
}

export function FullscreenIcon({ expanded, size = 15 }: { expanded: boolean; size?: number }) {
  return <MovingIcon on={expanded} icons={["fullscreen", "fullscreen-exit"]} strokes={fullscreenStrokes} duration={200} size={size} />;
}
