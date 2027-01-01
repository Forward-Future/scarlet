import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import { filmstripBatches } from "@scarlet/timeline";
import { api } from "../../lib/client";
import { TimelineWaveform, type WaveformMedia } from "./TimelineWaveform";
import { QueuedImg, useStillTurn } from "./QueuedImg";
import { timelineFrameUrl } from "./thumbs";
import { useArrival, useLaneHold, wavePhase } from "./laneLoading";
import { drawStrips, fillSlots, keepStrip, snapshotStrip, type ShownStrip } from "./shownStills";
import type { ProjectTabState } from "../../stores/projectTabCache";

export type FrameAt = (time: number, exact?: boolean) => string | undefined;

export interface PreviewStrip { id: string; version: string; fps: number }

/** Raised when every strip comes out different, as the window keeps the ones it holds for good. 2: iPhone HDR footage as bright as its stills. */
const STRIP_REVISION = "2";

export function stripUrl(preview: PreviewStrip, frames: number[]) {
  const url = new URL(api.fileUrl(`/renders/${encodeURIComponent(preview.id)}/filmstrip`));
  url.searchParams.set("version", preview.version);
  url.searchParams.set("frames", frames.join(","));
  url.searchParams.set("layout", "source-aspect");
  url.searchParams.set("rev", STRIP_REVISION);
  return url.toString();
}

/** One request supplies every cell of this sheet. Crop each frame inside its own time slot. */
function FilmstripSheet({ src, frames, pictureAspect, style, loaded, onLoad, onError }: {
  src: string; frames: number; pictureAspect: number; style: CSSProperties; loaded: boolean;
  onLoad(): void; onError(): void;
}) {
  const [shown, release, attach] = useStillTurn(src);
  return Array.from({ length: frames }, (_, index) => <div key={index} className="timeline-sheet-cell" style={style}>
    <span style={{ aspectRatio: pictureAspect, width: `max(100%, ${100 * pictureAspect}cqh)` }}>
      <img ref={attach} src={shown} alt="" draggable={false} decoding="async" data-loaded={loaded || undefined}
        style={{ width: `${frames * 100}%`, left: `${-index * 100}%` }}
        onLoad={index === 0 ? () => { release(); onLoad(); } : undefined}
        onError={index === 0 ? () => { release(); onError(); } : undefined} />
    </span>
  </div>);
}

/** How long the stills a rebuilt lane held stay over the new ones: the new ones' left-to-right fade (workspace.css). */
const HELD_FADE_MS = 600;

export interface HeldStills { subject: string; built: string; view: string; cells: Element[]; pictured: boolean[] }
/**
 * A new working cut builds the timeline again and every still on it is a new picture from the engine. The lane built in
 * its place keeps showing the old stills, of the same footage, until its own have landed, instead of going blank. It
 * hands on whatever it shows, its own stills and the held ones in the slots its own haven't reached: a pass saves a new
 * cut every few seconds, and on 2026-11-21 no lane finished before the next replaced it, so the timeline stayed empty.
 */
interface Carry { subject: string; built: string; start: number; duration: number; held: RefObject<HeldStills | undefined>;
  /** The strips this footage has shown, which a zoom moves until the new stretch's own pictures land. */
  strips: RefObject<ShownStrip[]>; tab?: Pick<ProjectTabState, "filmstrip">; filmstripKey?: string }
export const HeldStillsContext = createContext<Carry | null>(null);

/** Stills shown by the timeline this one was built in place of: not a zoom's other window, which shows another stretch. */
function heldFor(carry: Carry | null, view: string) {
  const held = carry?.held.current;
  return carry && held && held.subject === carry.subject && held.built !== carry.built && held.view === view ? held : undefined;
}

const Filmstrip = memo(function Filmstrip({ start, duration, visibleStart, visibleSpan, pictureAspect, frameAt, preview, hold, onLoading }: {
  start: number; duration: number; visibleStart: number; visibleSpan: number; pictureAspect: number; frameAt: FrameAt; preview?: PreviewStrip | null;
  /** Keep the stills back a moment while the sound lane is about to land, so both arrive together. */
  hold?: boolean; onLoading?(loading: boolean): void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const carry = useContext(HeldStillsContext);
  const lastShown = useRef<ShownStrip>(undefined);
  useLayoutEffect(() => () => {
    const strip = lastShown.current;
    lastShown.current = undefined;
    if (strip && carry?.tab && carry.filmstripKey) {
      const snapshot = snapshotStrip(strip, pictureAspect);
      if (snapshot) carry.tab.filmstrip = { key: carry.filmstripKey, strips: [snapshot] };
    }
  }, [carry, pictureAspect]);
  const [{ count, backed: opened }, setGrid] = useState(() => ({ count: 0, backed: !!carry?.strips.current.length }));
  const [failed, setFailed] = useState<string>();
  // Keep successful stills visible while later requests wait for a connection.
  const [settled, setSettled] = useState<ReadonlyMap<string, boolean>>(new Map());
  useLayoutEffect(() => {
    const el = strip.current!;
    const measure = () => {
      const hidden = getComputedStyle(el).visibility === "hidden";
      const width = el.clientWidth;
      const frameWidth = el.clientHeight * pictureAspect;
      // Even very narrow formats get a legible thumbnail.
      const next = width && frameWidth ? Math.max(1, Math.round(width / Math.max(24, frameWidth))) : 0;
      // Full screen hides the widened lane; keep its stills until it is visible again.
      // Opening Transcript changes the number of slots without remounting this lane. The previous
      // strip can cover the new slots just as it does during a zoom, until each new picture arrives.
      const backed = !!carry?.strips.current.length;
      setGrid(current => current.count === next || (current.count && hidden) ? current : { count: next, backed });
    };
    measure();
    // Wait for panel resizing to settle before requesting a new set of stills.
    let timer: number;
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = window.setTimeout(measure, 120);
    });
    observer.observe(el);
    return () => { observer.disconnect(); clearTimeout(timer); };
  }, [pictureAspect, carry]);
  const cached = preview && preview.id !== failed ? preview : undefined;
  const drawn = duration > 0 && preview !== null;
  // The lane re-renders while its stills load; sample the range only when it changes.
  const stills = useMemo(() => {
    if (!drawn) return [];
    const times = Array.from({ length: count }, (_, i) => start + duration * (i + 0.5) / count);
    if (!cached) return times.map((time, i) => ({ key: String(i), src: timelineFrameUrl(frameAt(time, true)), span: 1 }));
    const sheets = filmstripBatches(times.map(t => Math.floor(t * cached.fps + 1e-7)), cached.fps);
    return sheets.map((group, i) => ({ key: `${cached.id}-${i}-${group}`, src: stripUrl(cached, group), span: group.length }));
  }, [drawn, cached, count, start, duration, frameAt]);
  const wanted = useMemo(() => new Set(stills.flatMap(still => still.src ? [still.src] : [])), [stills]);
  const pending = stills.some(({ src }) => src && !settled.has(src));
  const hasPicture = stills.some(({ src }) => src && settled.get(src));
  // Only the first useful picture participates in the brief shared arrival with the sound lane.
  // Later slots fade in independently, even if the last request stalls.
  const loading = pending && !hasPicture;
  // A backed strip is already visible. Don't hide a ready waveform while
  // the new image elements catch up with it on a tab switch or resize.
  useLayoutEffect(() => onLoading?.(loading && !opened), [onLoading, loading, opened]);
  const waiting = loading || !!hold;
  const arriving = useArrival(waiting);
  const view = carry && start === carry.start && duration === carry.duration ? "full" : `${start}/${duration}`;
  const [held, setHeld] = useState(() => heldFor(carry, view));
  // The video's finished render takes over from single frames on the same lane, and every picture on it is a new one.
  // What it showed stays until they land, as for a timeline built again, instead of the lane going blank by itself.
  const [source, setSource] = useState(cached?.id);
  if (source !== cached?.id) {
    setSource(cached?.id);
    const shown = carry?.held.current;
    if (shown && shown.subject === carry.subject && shown.view === view) setHeld(shown);
  }
  const overlay = useRef<HTMLDivElement>(null);
  const complete = preview !== null && (duration <= 0 || (count > 0 && !pending));
  // Which slots show a picture of the lane's own, in order: a sheet fills several.
  const ownPictured = useMemo(() => stills.flatMap(still => Array<boolean>(still.span).fill(!!still.src && settled.get(still.src) === true)),
    [stills, settled]);
  // Held stills that line up with the lane's slots go one by one as the lane's own cover them, and the rest once every
  // still has settled. After a resize the grids no longer match, so uncover the new grid on its first picture.
  const aligned = !!held && held.cells.length === ownPictured.length;
  const reveal = !waiting && (complete || (!aligned && hasPicture));
  useLayoutEffect(() => {
    const el = overlay.current;
    if (el && held && held.cells.some(cell => cell.parentElement !== el)) {
      for (const cell of held.cells) cell.removeAttribute("data-covered");
      el.replaceChildren(...held.cells);
    }
  }, [held]);
  useLayoutEffect(() => {
    if (!held || !aligned) return;
    Array.from(overlay.current?.children ?? []).forEach((cell, i) => cell.toggleAttribute("data-covered", !waiting && !!ownPictured[i]));
  }, [held, aligned, waiting, ownPictured]);
  useLayoutEffect(() => {
    if (!carry) return;
    // The old lane unmounts before the new layout effects run. Move its already-decoded cells across intact:
    // this preserves sheet cropping and avoids an extra round of requests for the previous cut.
    const own = Array.from(strip.current!.querySelectorAll(":scope > div:not(.filmstrip-wait, .filmstrip-held)"));
    // Until every still of its own has settled, a slot its own hasn't reached hands on the held still there.
    const heldSlot = (i: number) => !complete && aligned && held!.cells.length === own.length && !!held!.pictured[i] && !ownPictured[i];
    const cells = own.map((cell, i) => heldSlot(i) ? held!.cells[i]! : cell);
    const pictured = own.map((_, i) => !!ownPictured[i] || heldSlot(i));
    if (pictured.some(Boolean)) {
      carry.held.current = { subject: carry.subject, built: carry.built, view, cells, pictured };
    } else if (complete || (carry.held.current?.built === carry.built && carry.held.current.view === view)) {
      // An empty or failed batch is terminal: once known, the next lane mustn't show footage from an older cut.
      carry.held.current = undefined;
    }
  }, [carry, complete, view, held, aligned, ownPictured]);
  // A zoom shows the strips so far, drawn where the view is now. They stay under this one's slots until its own
  // pictures have landed: slots that never get one go back to empty, as they would with nothing under them.
  const backdrop = useRef<HTMLCanvasElement>(null);
  const backed = opened && (!complete || ownPictured.every(Boolean));
  const off = visibleStart !== start || visibleSpan !== duration;
  const moving = off && !!carry?.strips.current.length;
  useLayoutEffect(() => {
    const el = backdrop.current, ctx = el?.getContext("2d");
    if (!carry || !ctx || !carry.strips.current.length || !(moving || opened)) return;
    const { clientWidth: width, clientHeight: height } = el!;
    const density = window.devicePixelRatio || 1;
    const across = Math.round(width * density), down = Math.round(height * density);
    if (el!.width !== across) el!.width = across;
    if (el!.height !== down) el!.height = down;
    ctx.setTransform(density, 0, 0, density, 0, 0);
    // A new working cut is a little longer or shorter: the whole timeline's strip is still the whole timeline's.
    drawStrips(ctx, width, height, { from: visibleStart, span: visibleSpan },
      carry.strips.current.map(s => s.full ? { ...s, from: carry.start, span: carry.duration } : s));
  }, [carry, visibleStart, visibleSpan, moving, opened, count]);
  // After the drawing: what it shows now dissolves into this strip, which only the next zoom moves.
  useLayoutEffect(() => {
    if (!carry || off || waiting) return;
    if (complete && !hasPicture) {
      carry.strips.current = [];
      return;
    }
    if (!hasPicture) return;
    const cells = strip.current!.querySelectorAll(":scope > div:not(.filmstrip-wait, .filmstrip-held)");
    const slots = stills.flatMap(still => Array.from({ length: still.span }, (_, index) => ({ index, frames: still.span }))).map((slot, i) => {
      const img = ownPictured[i] ? cells[i]?.querySelector("img") : undefined;
      return img ? { ...slot, img } : undefined;
    });
    const shown = { from: start, span: duration, full: view === "full", stills: fillSlots(slots) };
    carry.strips.current = keepStrip(carry.strips.current, shown);
    if (complete) lastShown.current = shown;
  }, [carry, off, waiting, complete, hasPicture, stills, ownPictured, start, duration, view]);
  // Once the lane's own stills are shown, the held ones fade out over them, then go.
  useEffect(() => {
    if (!held || !reveal) return;
    const timer = window.setTimeout(() => setHeld(undefined), HELD_FADE_MS);
    return () => clearTimeout(timer);
  }, [held, reveal]);
  // While panning or zooming only the canvas moves. Keep the same image cells until their
  // sources, geometry or loading state change, including any stills that arrive mid-gesture.
  const cells = useMemo(() => {
    const settle = (src: string, loaded: boolean) => setSettled(done => {
      if (done.get(src) === loaded) return done;
      const next = new Map([...done].filter(([url]) => wanted.has(url)));
      return next.set(src, loaded);
    });
    return stills.map((still, i) => {
      // After a wait the stills fade in from left to right.
      const order = { "--at": (stills.length > 1 ? i / (stills.length - 1) : 0).toFixed(3) } as CSSProperties;
      const src = still.src;
      if (cached && src) return <FilmstripSheet key={still.key} src={src} frames={still.span} pictureAspect={pictureAspect}
        style={order} loaded={settled.get(src) === true} onLoad={() => settle(src, true)} onError={() => setFailed(cached.id)} />;
      return <div key={still.key}>{src && <QueuedImg key={src} src={src} alt="" draggable={false} decoding="async"
        data-loaded={settled.get(src) || undefined} style={order} onLoad={() => settle(src, true)}
        onError={e => { e.currentTarget.hidden = true; settle(src, false); }} />}</div>;
    });
  }, [stills, cached, pictureAspect, settled, wanted]);
  // The glow starts at the shared wave's current point, so it moves with the sound lane's ripple.
  const phase = useMemo(() => waiting ? wavePhase() : undefined, [waiting]);
  return <div ref={strip} className={`timeline-filmstrip${waiting ? " is-loading" : ""}${arriving ? " is-arriving" : ""}${backed ? " is-backed" : ""}${moving ? " is-moving" : ""}`} aria-hidden="true"
    style={{ "--frames": Math.max(1, count), "--wave-phase": phase } as CSSProperties}>
    <canvas ref={backdrop} />
    {drawn && wanted.size > 0 && !held && !opened && <div className="filmstrip-wait"><i /></div>}
    {held && <div ref={overlay} className="filmstrip-held" data-leaving={reveal || undefined} />}
    {cells}
  </div>;
});

/** The picture and its sound over one window of time. Each loads on its own; see useLaneHold. */
export function MediaLanes({ start, duration, pictureAspect, frameAt, preview, waveform, visibleStart, visibleSpan }: {
  start: number; duration: number; pictureAspect: number; frameAt: FrameAt; preview?: PreviewStrip | null; waveform?: WaveformMedia; visibleStart: number; visibleSpan: number;
}) {
  const { report, held } = useLaneHold();
  const picture = useCallback((loading: boolean) => report("picture", loading), [report]);
  const sound = useCallback((loading: boolean) => report("sound", loading), [report]);
  return <>
    <Filmstrip key={`${start}/${duration}`} start={start} duration={duration} visibleStart={visibleStart} visibleSpan={visibleSpan} pictureAspect={pictureAspect} frameAt={frameAt} preview={preview} hold={held === "picture"} onLoading={picture} />
    {waveform && <TimelineWaveform {...waveform} start={start} duration={duration} visibleStart={visibleStart} visibleSpan={visibleSpan}
      hold={held === "sound"} onLoading={sound} />}
  </>;
}
