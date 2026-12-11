import { useEffect, useRef } from "react";

/**
 * Soft purple haze that drifts slowly round the message box's edge until the editor starts typing or speaking.
 *
 * Drawn directly onto a padded 2D canvas (cleared every frame) using a pre-rendered smooth radial glow stamp
 * instead of a CSS-blurred `will-change` SVG, so macOS WebKit never leaves faint rectangular redraw smears behind
 * as it moves, and the glow fades smoothly to zero inside the dock's 12px margin without clipping flat against the
 * panel seam or window edge.
 */

const PAD = 12;
const CORNER_RADIUS = 15.5;
const LAP_MS = 8000;
const ARC_FRACTION = 0.48;
const GLOW_R = 168;
const GLOW_G = 124;
const GLOW_B = 226;
const STAMP_RADIUS = 11.5;
const STAMP_STEP = 2.5;
const PEAK_STAMP_ALPHA = 0.04;

/** Builds a single offscreen radial glow sprite whose alpha falls smoothly to exact 0 at STAMP_RADIUS. */
function makeGlowStamp(dpr: number): HTMLCanvasElement | null {
  const size = Math.ceil(STAMP_RADIUS * 2 * dpr);
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const img = ctx.createImageData(size, size);
  const data = img.data;
  const center = size / 2;
  const maxR = STAMP_RADIUS * dpr;

  for (let py = 0; py < size; py++) {
    const dy = py + 0.5 - center;
    for (let px = 0; px < size; px++) {
      const dx = px + 0.5 - center;
      const u = Math.hypot(dx, dy) / maxR;
      if (u >= 1) continue;
      // Smooth C1 bell: flat top (no bright center line) and zero slope at u = 1 (no hard outer edge).
      const falloff = Math.pow(1 - u * u, 2.2);
      const i = (py * size + px) * 4;
      data[i] = GLOW_R;
      data[i + 1] = GLOW_G;
      data[i + 2] = GLOW_B;
      data[i + 3] = Math.round(falloff * 255);
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/** Returns the (x, y) point at clockwise arc length `s` along a rounded rectangle's perimeter. */
function pointOnRoundedRect(
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  s: number,
): [number, number] {
  const lh = Math.max(0, w - 2 * r);
  const lv = Math.max(0, h - 2 * r);
  const lc = (Math.PI / 2) * r;
  const perimeter = 2 * lh + 2 * lv + 4 * lc;
  let d = ((s % perimeter) + perimeter) % perimeter;

  if (d <= lh) return [x + r + d, y];
  d -= lh;
  if (d <= lc) {
    const a = -Math.PI / 2 + d / r;
    return [x + w - r + Math.cos(a) * r, y + r + Math.sin(a) * r];
  }
  d -= lc;
  if (d <= lv) return [x + w, y + r + d];
  d -= lv;
  if (d <= lc) {
    const a = d / r;
    return [x + w - r + Math.cos(a) * r, y + h - r + Math.sin(a) * r];
  }
  d -= lc;
  if (d <= lh) return [x + w - r - d, y + h];
  d -= lh;
  if (d <= lc) {
    const a = Math.PI / 2 + d / r;
    return [x + r + Math.cos(a) * r, y + h - r + Math.sin(a) * r];
  }
  d -= lc;
  if (d <= lv) return [x, y + h - r - d];
  d -= lv;
  const a = Math.PI + d / r;
  return [x + r + Math.cos(a) * r, y + r + Math.sin(a) * r];
}

export function ComposerHintGlow() {
  const hostRef = useRef<HTMLSpanElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const motionQuery = typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)")
      : null;

    let cssW = 0;
    let cssH = 0;
    let dpr = 1;
    let stamp: HTMLCanvasElement | null = null;
    let raf = 0;
    let startTime = 0;

    const measure = () => {
      const rect = host.getBoundingClientRect();
      const nextW = Math.round(rect.width);
      const nextH = Math.round(rect.height);
      const nextDpr = Math.max(1, window.devicePixelRatio || 1);
      if (nextDpr !== dpr || !stamp) stamp = makeGlowStamp(nextDpr);
      if (nextW === cssW && nextH === cssH && nextDpr === dpr) return;
      cssW = nextW;
      cssH = nextH;
      dpr = nextDpr;
      canvas.width = Math.max(1, Math.round(cssW * dpr));
      canvas.height = Math.max(1, Math.round(cssH * dpr));
    };

    const draw = (now: number) => {
      raf = 0;
      if (document.hidden || motionQuery?.matches) return;
      measure();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);

      // Border centerline sits PAD + 0.5px inside the host box (host has inset: -(PAD + 1px) inside the padding box).
      const x = PAD + 0.5;
      const y = PAD + 0.5;
      const w = cssW - 2 * PAD - 1;
      const h = cssH - 2 * PAD - 1;
      if (stamp && w > 4 && h > 4) {
        const r = Math.min(CORNER_RADIUS, w / 2, h / 2);
        const perimeter = 2 * Math.max(0, w - 2 * r) + 2 * Math.max(0, h - 2 * r) + 2 * Math.PI * r;
        if (!startTime) startTime = now;
        const progress = ((now - startTime) % LAP_MS) / LAP_MS;
        const arcLen = perimeter * ARC_FRACTION;
        const tailStart = progress * perimeter;
        const count = Math.max(8, Math.round(arcLen / STAMP_STEP));
        const diameter = STAMP_RADIUS * 2;

        for (let i = 0; i <= count; i++) {
          const u = i / count;
          // Smooth sine envelope from 0 -> 1 -> 0 so both ends dissolve seamlessly with no sharp start or stop.
          const weight = Math.sin(Math.PI * u);
          const alpha = PEAK_STAMP_ALPHA * weight;
          if (alpha <= 0.001) continue;
          const [px, py] = pointOnRoundedRect(x, y, w, h, r, tailStart + u * arcLen);
          ctx.globalAlpha = alpha;
          ctx.drawImage(stamp, px - STAMP_RADIUS, py - STAMP_RADIUS, diameter, diameter);
        }
        ctx.globalAlpha = 1;
      }

      raf = requestAnimationFrame(draw);
    };

    const sync = () => {
      if (document.hidden || motionQuery?.matches) {
        if (raf) { cancelAnimationFrame(raf); raf = 0; }
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      } else if (!raf) {
        raf = requestAnimationFrame(draw);
      }
    };

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(host);
    document.addEventListener("visibilitychange", sync);
    motionQuery?.addEventListener?.("change", sync);
    measure();
    sync();

    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro?.disconnect();
      document.removeEventListener("visibilitychange", sync);
      motionQuery?.removeEventListener?.("change", sync);
    };
  }, []);

  return (
    <span ref={hostRef} className="composer-hint-orbit" aria-hidden="true">
      <canvas ref={canvasRef} className="composer-hint-glow" />
    </span>
  );
}
