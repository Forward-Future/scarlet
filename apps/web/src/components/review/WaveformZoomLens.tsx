import { memo, useEffect, useMemo, useState, type CSSProperties } from "react";
import type { TimeRange } from "@scarlet/timeline";
import type { WaveformResponse } from "@scarlet/shared";
import {
  audioSpans,
  cachedPeaks,
  NO_SPANS,
  readPeaks,
  useStableSpans,
  waveformBars,
  waveformPaths,
  waveformScale,
  type Span,
  type WaveformMedia,
} from "./TimelineWaveform";

/** Default zoomed audio window (±0.5 s) and tighter fallback (±0.25 s) when the timeline is already zoomed close. */
const LENS_WIDE_SPAN = 1.0;
const LENS_TIGHT_SPAN = 0.5;
/** Minimum magnification over the timeline's own waveform density before showing the inline lens. */
const MIN_MAGNIFICATION = 1.35;
/** Buffered read step and span so jogging frames across several seconds never refetches per frame. */
const CHUNK_STEP_SECONDS = 8;
const CHUNK_HALF_SECONDS = 8;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export interface WaveformLensLayout {
  lensWidth: number;
  leftPx: number;
  cursorPx: number;
  lensSpan: number;
  windowStart: number;
  windowEnd: number;
  frameWidthPx: number;
}

/** Pick the zoomed audio window span (1.0 s or 0.5 s), or null when the timeline already matches or beats that density. */
export function waveformZoomSpan({ span, start, end, width, lensWidth }: {
  span: number; start: number; end: number; width: number; lensWidth: number;
}): number | null {
  const total = end - start;
  if (!(width > 0) || !(lensWidth > 0) || !(span > 0) || !(total > 0)) return null;
  const ratio = width / lensWidth;
  let targetSpan: number;
  if (span > ratio * LENS_WIDE_SPAN * MIN_MAGNIFICATION) targetSpan = LENS_WIDE_SPAN;
  else if (span > ratio * LENS_TIGHT_SPAN * MIN_MAGNIFICATION) targetSpan = LENS_TIGHT_SPAN;
  else return null;
  return Math.min(targetSpan, Math.max(0.25, total));
}

/**
 * Compute where the inline waveform magnifier sits and what slice of audio it zooms to.
 * Returns null when the timeline itself is already zoomed close enough to show full audio detail.
 */
export function waveformLensLayout({ time, at, span, start, end, width, fps }: {
  time: number; at: number; span: number; start: number; end: number; width: number; fps: number;
}): WaveformLensLayout | null {
  const total = end - start;
  if (!(width > 0) || !(span > 0) || !(total > 0) || !Number.isFinite(time)) return null;
  const lensWidth = Math.min(300, Math.min(width, Math.max(180, width * 0.52)));
  const lensSpan = waveformZoomSpan({ span, start, end, width, lensWidth });
  if (lensSpan === null) return null;

  const atPx = clamp((at / 100) * width, 0, width);
  const leftPx = clamp(atPx - lensWidth / 2, 0, Math.max(0, width - lensWidth));
  const cursorPx = clamp(atPx - leftPx, 0, lensWidth);
  const cursorRatio = lensWidth > 0 ? cursorPx / lensWidth : 0.5;
  const windowStart = time - cursorRatio * lensSpan;
  const windowEnd = windowStart + lensSpan;
  const safeFps = fps > 0 && Number.isFinite(fps) ? fps : 30;
  const frameWidthPx = clamp((1 / safeFps) / lensSpan * lensWidth, 6, lensWidth * 0.25);
  return {
    lensWidth,
    leftPx,
    cursorPx,
    lensSpan,
    windowStart,
    windowEnd,
    frameWidthPx,
  };
}

/** Quantized 16-second window around `time` so frame-by-frame scrubbing reuses one high-res waveform read. */
export function waveformZoomChunk(time: number, start: number, end: number) {
  const bucket = Math.floor(time / CHUNK_STEP_SECONDS);
  const center = bucket * CHUNK_STEP_SECONDS + CHUNK_STEP_SECONDS / 2;
  const from = Math.max(start, center - CHUNK_HALF_SECONDS);
  const to = Math.min(end, Math.max(from + 1, center + CHUNK_HALF_SECONDS));
  return { from, to };
}

/** Whether the media around `time` has any audible track to magnify. */
export function hasZoomableAudio(waveform: WaveformMedia | undefined, time: number, start: number, end: number) {
  if (!waveform || !(end > start)) return false;
  const { from, to } = waveformZoomChunk(time, start, end);
  return audioSpans({ ...waveform, timeline: waveform.audioFrom ?? waveform.timeline }, from, to).length > 0;
}

/** Shared buffered high-res waveform peak reader and stable chunk-wide loudness scale. */
function useWaveformZoomBars({ waveform, time, start, end, windowStart, lensSpan, lensWidth }: {
  waveform: WaveformMedia;
  time: number;
  start: number;
  end: number;
  windowStart: number;
  lensSpan: number;
  lensWidth: number;
}) {
  const { from: chunkFrom, to: chunkTo } = waveformZoomChunk(time, start, end);
  const chunkDuration = Math.max(0, chunkTo - chunkFrom);
  const { timeline, source, media, mediaPaused, original, scaleWith, audioFrom } = waveform;

  const shown = useStableSpans(
    useMemo(() => audioSpans({ timeline: audioFrom ?? timeline, source, media, original }, chunkFrom, chunkTo),
      [audioFrom, timeline, source, media, original, chunkFrom, chunkTo]),
    chunkFrom, chunkDuration,
  );
  const reference = useStableSpans(
    useMemo(() => scaleWith && !source ? audioSpans({ timeline: scaleWith, media }, chunkFrom, chunkTo) : NO_SPANS,
      [scaleWith, source, media, chunkFrom, chunkTo]),
    chunkFrom, chunkDuration,
  );
  const spans = useMemo(() => reference.length ? [...shown, ...reference] : shown, [shown, reference]);
  const preparing = useMemo(() => spans.some(s => s.ingesting), [spans]);

  const initialWaves = useMemo(
    () => shown.length && !preparing ? cachedPeaks(spans, chunkFrom, chunkTo) : undefined,
    [spans, shown.length, preparing, chunkFrom, chunkTo],
  );
  const [loaded, setLoaded] = useState<{ spans: Span[]; waves: Map<string, WaveformResponse> }>();

  useEffect(() => {
    let stale = false;
    if (chunkDuration > 0 && shown.length) {
      void readPeaks(spans, chunkFrom, chunkTo, () => stale).then(waves => {
        if (!stale && !preparing && waves.size > 0) setLoaded({ spans, waves });
      });
    }
    return () => { stale = true; };
  }, [spans, shown.length, preparing, chunkFrom, chunkTo, chunkDuration, mediaPaused]);

  // Prefer the high-res chunk once loaded; fall back to cached timeline peaks so frame 0 renders immediately.
  const activeWaves = loaded?.spans === spans ? loaded.waves : initialWaves?.size ? initialWaves : loaded?.waves;

  // Compute one stable amplitude scale across the surrounding chunk so silence stays flat and heights never pump.
  const scale = useMemo(() => {
    if (!activeWaves?.size || !(chunkDuration > 0)) return undefined;
    const chunkBars = waveformBars(shown, activeWaves, chunkFrom, chunkDuration, 320).body;
    const refBars = reference.length ? waveformBars(reference, activeWaves, chunkFrom, chunkDuration, 320).body : undefined;
    return waveformScale(chunkBars, refBars);
  }, [activeWaves, shown, reference, chunkFrom, chunkDuration]);

  const barCount = lensWidth > 0 && lensSpan > 0 ? Math.max(64, Math.min(180, Math.round(lensWidth / 2.2))) : 0;
  const paths = useMemo(() => {
    if (!activeWaves?.size || !scale || !barCount || !(lensSpan > 0)) return undefined;
    const { body, clipped } = waveformBars(shown, activeWaves, windowStart, lensSpan, barCount);
    return waveformPaths(body, scale, clipped);
  }, [activeWaves, shown, scale, barCount, windowStart, lensSpan]);

  return { shown, barCount, paths };
}

function WaveformZoomSvg({ barCount, start, end, windowStart, windowEnd, lensSpan, paths }: {
  barCount: number;
  start: number;
  end: number;
  windowStart: number;
  windowEnd: number;
  lensSpan: number;
  paths?: { bars: string; clips?: string };
}) {
  const ticks: { x: number; whole: boolean }[] = [];
  const firstTick = Math.ceil(Math.max(start, windowStart) * 4) / 4;
  const lastTick = Math.min(end, windowEnd);
  for (let t = firstTick; t <= lastTick + 1e-6; t += 0.25) {
    const x = ((t - windowStart) / lensSpan) * barCount;
    if (x >= 0 && x <= barCount) ticks.push({ x, whole: Math.abs(t - Math.round(t)) < 1e-4 });
  }
  const lineStart = clamp(((start - windowStart) / lensSpan) * barCount, 0, barCount);
  const lineEnd = clamp(((end - windowStart) / lensSpan) * barCount, 0, barCount);

  return (
    <svg width="100%" height="100%" viewBox={`0 0 ${barCount} 100`} preserveAspectRatio="none">
      {ticks.map((tick, i) => (
        <line
          key={i}
          x1={tick.x.toFixed(2)}
          x2={tick.x.toFixed(2)}
          y1={tick.whole ? 76 : 86}
          y2={100}
          stroke="currentColor"
          opacity={tick.whole ? ".28" : ".14"}
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {lineEnd > lineStart && (
        <line x1={lineStart} x2={lineEnd} y1="50" y2="50" stroke="currentColor" opacity=".24" vectorEffect="non-scaling-stroke" />
      )}
      {paths?.bars && <path d={paths.bars} stroke="currentColor" strokeWidth={0.78} />}
      {paths?.clips && <path className="waveform-clip" d={paths.clips} stroke="var(--color-bad)" strokeWidth={0.78} />}
    </svg>
  );
}

export interface WaveformZoomLensProps {
  waveform: WaveformMedia;
  time: number;
  at: number;
  span: number;
  start: number;
  end: number;
  width: number;
  fps: number;
}

/**
 * Magnified audio lens rendered directly over the timeline's waveform lane while scrubbing frame-by-frame
 * or holding on a marked range end. Keeps the floating picture loupe compact while exposing fine word boundaries.
 */
export const WaveformZoomLens = memo(function WaveformZoomLens({ waveform, time, at, span, start, end, width, fps }: WaveformZoomLensProps) {
  const layout = waveformLensLayout({ time, at, span, start, end, width, fps });
  const { shown, barCount, paths } = useWaveformZoomBars({
    waveform,
    time,
    start,
    end,
    windowStart: layout?.windowStart ?? time,
    lensSpan: layout?.lensSpan ?? 0,
    lensWidth: layout?.lensWidth ?? 0,
  });

  if (!layout || !shown.length) return null;

  return <>
    <div
      className="waveform-zoom-lens"
      aria-hidden="true"
      data-span={layout.lensSpan}
      data-time={time.toFixed(3)}
      style={{
        left: `${layout.leftPx}px`,
        width: `${layout.lensWidth}px`,
        "--lens-cursor": `${layout.cursorPx}px`,
        "--lens-frame-width": `${layout.frameWidthPx}px`,
      } as CSSProperties}
    >
      <span className="waveform-zoom-frame" />
      <WaveformZoomSvg
        barCount={barCount}
        start={start}
        end={end}
        windowStart={layout.windowStart}
        windowEnd={layout.windowEnd}
        lensSpan={layout.lensSpan}
        paths={paths}
      />
      <span className="waveform-zoom-needle" />
      <span className="waveform-zoom-mask-l" />
      <span className="waveform-zoom-mask-r" />
    </div>
  </>;
});

export interface EmbeddedWaveformZoomProps {
  waveform: WaveformMedia;
  time: number;
  span: number;
  start: number;
  end: number;
  width: number;
  stripWidth: number;
  fps: number;
  /** The live cut/edit range so the cut side is shaded right on the magnified waveform. */
  band?: TimeRange;
  tone?: "cut" | "call" | "edit";
  /** Original edge position before the drag began, drawn as a faint dashed reference when in view. */
  origEdge?: number;
}

/**
 * Centered zoomed audio strip embedded inside the compact cut-edge precise loupe above the timeline,
 * so the timeline's own waveform and cut edge remain completely uncovered underneath.
 */
export const EmbeddedWaveformZoom = memo(function EmbeddedWaveformZoom({
  waveform, time, span, start, end, width, stripWidth, fps, band, tone = "cut", origEdge,
}: EmbeddedWaveformZoomProps) {
  const lensWidth = Math.max(160, stripWidth);
  const lensSpan = waveformZoomSpan({ span, start, end, width, lensWidth });
  const windowStart = lensSpan ? time - lensSpan / 2 : time;
  const windowEnd = lensSpan ? time + lensSpan / 2 : time;
  const { shown, barCount, paths } = useWaveformZoomBars({
    waveform,
    time,
    start,
    end,
    windowStart,
    lensSpan: lensSpan ?? 0,
    lensWidth: lensSpan ? lensWidth : 0,
  });

  if (!lensSpan || !shown.length || !Number.isFinite(time)) return null;

  const safeFps = fps > 0 && Number.isFinite(fps) ? fps : 30;
  const frameWidthPx = clamp((1 / safeFps) / lensSpan * lensWidth, 6, lensWidth * 0.25);
  const toPercent = (t: number) => ((t - windowStart) / lensSpan) * 100;
  const bandLeft = band && band.end > band.start ? clamp(toPercent(band.start), 0, 100) : 0;
  const bandRight = band && band.end > band.start ? clamp(toPercent(band.end), 0, 100) : 0;
  const showOrigin = origEdge !== undefined && origEdge >= windowStart && origEdge <= windowEnd
    && Math.abs(origEdge - time) >= 0.5 / safeFps;

  return (
    <span
      className={`waveform-zoom-inline is-${tone}`}
      aria-hidden="true"
      data-span={lensSpan}
      data-time={time.toFixed(3)}
      style={{
        "--lens-cursor": "50%",
        "--lens-frame-width": `${frameWidthPx}px`,
      } as CSSProperties}
    >
      {bandRight > bandLeft && (
        <span
          className={`waveform-zoom-band is-${tone}`}
          style={{ left: `${bandLeft}%`, width: `${bandRight - bandLeft}%` }}
        />
      )}
      {showOrigin && (
        <i className="waveform-zoom-origin" style={{ left: `${toPercent(origEdge!)}%` }} />
      )}
      <span className="waveform-zoom-frame" />
      <WaveformZoomSvg
        barCount={barCount}
        start={start}
        end={end}
        windowStart={windowStart}
        windowEnd={windowEnd}
        lensSpan={lensSpan}
        paths={paths}
      />
      <span className="waveform-zoom-needle" />
      <span className="waveform-zoom-mask-l" />
      <span className="waveform-zoom-mask-r" />
    </span>
  );
});
