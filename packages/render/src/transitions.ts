/**
 * Pro-quality transition compositing on the output clock.
 *
 * Where each transition plays is planned in @scarlet/timeline (`planTransitions`), on the timeline as edited, inside
 * the graph and inside each section's cache key, so a transition only re-renders the sections around its join.
 *
 * Every per-frame filter uses `enable='between(t,s,e)'` so frames outside the transition window run at zero overhead,
 * and evaluates purely from output time `t` relative to `m.start`/`m.end` so split section boundaries match seamlessly.
 */
import { planTransitions, type TransitionMotion } from "@scarlet/timeline";
import { fnum } from "./exec.js";
import { FRAME_SLACK } from "./graphTransform.js";

export { planTransitions };
export type { TransitionMotion };

/** The motions that touch a span of output, in that span's own clock (0 at `from`). */
export function motionsIn(motions: readonly TransitionMotion[] | undefined, from: number, to: number) {
  return (motions ?? []).filter(m => m.end > from && m.start < to).map(m => ({ ...m, start: m.start - from, end: m.end - from }));
}

/**
 * FFmpeg sizes the filters after a per-frame `scale` once, from the size that scale gives at time 0, and they keep
 * that size and its `iw` and `ih` for every frame. The stages that grow a layer run on a clock this many seconds on,
 * so time 0 is never inside a motion and that size is the layer's own, wherever in the motion a section starts.
 * The clock is moved by whole ticks and back by the same, so every frame keeps its place: setpts drops a fraction of
 * a tick, which on a clock that counts frames (1001/30000 s) is a frame. A million seconds is a whole number of
 * ticks at any rate written to six places; on a 1001 clock it is a millisecond out, which a motion doesn't show.
 */
const SIZE_CLOCK = 1_000_000;

/** Progress 0..1 across a motion at time variable `tVar` (`t` for overlay/scale/rotate, `T` for blend/geq). */
function progress(m: TransitionMotion, tVar: "t" | "T" = "t"): string {
  const d = Math.max(1e-6, m.end - m.start);
  return `clip((${tVar}-${fnum(m.start)})/${fnum(d)},0,1)`;
}

/** Smooth cubic S-curve (0..1). */
function cubic(p: string): string {
  return `(${p}*${p}*(3-2*${p}))`;
}

/** Snappy quintic S-curve (0..1): fast acceleration through the midpoint, soft landing. */
function quintic(p: string): string {
  return `(${p}*${p}*${p}*(${p}*(6*${p}-15)+10))`;
}

/** How far through the motion the picture is at output time `t`, eased: 0 before it, 1 after. */
function eased(m: TransitionMotion): string {
  const p = progress(m, "t");
  return m.type === "whip" || m.type === "spin" ? quintic(p) : cubic(p);
}

/** Bell curve 0 -> 1 -> 0 across the motion (for smooth optical blur and flare ramps). */
function bell(m: TransitionMotion, tVar: "t" | "T" = "T", squared = false): string {
  const s = `sin(PI*${progress(m, tVar)})`;
  return squared ? `pow(${s},2)` : s;
}

/** Windowed midpoint crossfade 0..1 across [a, b] of progress p (e.g. [0.34, 0.66]). */
function midRamp(m: TransitionMotion, a: number, b: number, tVar: "t" | "T" = "T"): string {
  const p = progress(m, tVar);
  const u = `clip((${p}-${fnum(a)})/${fnum(Math.max(1e-4, b - a))},0,1)`;
  return cubic(u);
}

/**
 * The transition's span on the output clock, for a timeline guard so heavy filters only run inside it: the same frames as
 * its layers show on (`overlayWindow`). A matte still up on the frame after let the background through where it never opened.
 */
const spanOf = (m: TransitionMotion, lead = FRAME_SLACK) => `between(t,${fnum(m.start - lead)},${fnum(m.end - 2 * FRAME_SLACK)})`;
const activeWindow = (m: TransitionMotion) => `enable='${spanOf(m)}'`;

/**
 * The span on a layer, whose pictures keep their own times. The first is put where the transition starts, rounded down to
 * a tick of its recording's clock (a 600th of a second on a phone), so it can come before the start as written, and for
 * that one frame the next picture showed whole. The arriving picture has none before its transition: its guard opens early.
 */
const layerSpan = (m: TransitionMotion) => spanOf(m, m.role === "in" ? 1 : FRAME_SLACK);
const layerWindow = (m: TransitionMotion) => `enable='${layerSpan(m)}'`;

/**
 * Safe fade wrapper that works even when a transition started before the current section (`m.start < 0`): the fade
 * can't start before time 0, so it runs on a clock moved on by as long as the transition has already played.
 * The clock is moved by whole ticks and back by the same, as `SIZE_CLOCK` is: setpts drops a fraction of a tick, and
 * a time written to six places is rarely a whole number of them, so moved by the bare seconds every frame came back
 * a tick early. On a clock that counts frames that is a frame, for the rest of the section.
 */
function shiftedFade(m: TransitionMotion, options: string): string[] {
  const early = Math.max(0, -m.start);
  const f = `fade=${options}:st=${fnum(m.start + early)}:d=${fnum(Math.max(1e-6, m.end - m.start))}`;
  const ticks = `round(${fnum(early)}/TB)`;
  return early ? [`setpts=PTS+${ticks}`, f, `setpts=PTS-${ticks}`] : [f];
}

/**
 * Apply pro-quality per-layer transition stages (directional Gaussian motion blur, smooth S-curve dissolves,
 * optical blur defocus, smooth zoom with mirrored edges, whip spin with overscan, soft-feathered diagonal wipe,
 * depth dimming on slide, and luma-matte pack alpha).
 *
 * Returns the final stream label after appending any needed branch lines into `lines`.
 */
export function applyLayerMotions(
  inLabel: string,
  motions: readonly TransitionMotion[],
  W: number,
  H: number,
  ffColor: (color: string) => string,
  nextLabel: (prefix: string) => string,
  lines: string[],
  lumaMaskFor?: (m: TransitionMotion) => string | undefined,
  tenBit = false,
): string {
  if (!motions.length) return inLabel;
  let cur = inLabel;
  // An HDR picture keeps its ten bits: in eight, a sky shows bands from the join to the end of its section.
  const layerFormat = tenBit ? "format=yuva444p10le" : "format=yuva444p";

  const pipe = (filters: string[]) => {
    if (!filters.length) return;
    const out = nextLabel("tm");
    lines.push(`${cur}${filters.join(",")}${out}`);
    cur = out;
  };

  /** Blend a Gaussian-blurred copy over the sharp stream using a smooth bell curve (zero pop-in, zero box artifacts). */
  const blendGaussian = (m: TransitionMotion, sigmaX: number, sigmaY: number, squared = true) => {
    const sLbl = nextLabel("ts");
    const bLbl = nextLabel("tb");
    const bdLbl = nextLabel("tbd");
    const out = nextLabel("tmb");
    const w = bell(m, "T", squared);
    lines.push(`${cur}${layerFormat},split=2${sLbl}${bLbl}`);
    lines.push(`${bLbl}gblur=sigma=${fnum(sigmaX)}:sigmaV=${fnum(sigmaY)}:steps=2:${layerWindow(m)}${bdLbl}`);
    lines.push(`${sLbl}${bdLbl}blend=all_expr='A*(1-${w})+B*${w}':${layerWindow(m)}${out}`);
    cur = out;
  };

  /**
   * Smoothly animate alpha of an incoming layer in 4:4:4 precision inside the transition window. The layer's own
   * alpha is scaled, not replaced: a see-through picture, rounded corners or a mask stay as they are while it arrives.
   */
  const animateAlpha = (m: TransitionMotion, alphaExpr01: string) => {
    pipe([
      layerFormat,
      `geq=lum='p(X,Y)':cb='p(X,Y)':cr='p(X,Y)':a='alpha(X,Y)*clip(${alphaExpr01},0,1)':${layerWindow(m)}`,
    ]);
  };

  /**
   * Grow the layer about its own middle by `factor` (of the motion's progress) inside the motion, and leave it at
   * its own size outside it: a clip shown smaller or larger than the frame stays the size it is shown. `fit` is
   * given the motion on the clock these stages run on and the layer's size as it is then, and brings it back to
   * the layer's own size.
   */
  const grownInMotion = (m: TransitionMotion, factor: (p: string) => string, fit: (late: TransitionMotion, grownBy: (side: string) => string) => string) => {
    const late = { ...m, start: m.start + SIZE_CLOCK, end: m.end + SIZE_CLOCK };
    const f = `if(${layerSpan(late)},${factor(progress(late, "t"))},1)`;
    // By a multiple of four, so half of it is a whole chroma sample and the middle stays where it was.
    const grownBy = (side: string) => `trunc(${side}*(${f}-1)/4)*4`;
    pipe([
      `setpts=PTS+round(${SIZE_CLOCK}/TB)`,
      `scale=w='iw+${grownBy("iw")}':h='ih+${grownBy("ih")}':eval=frame:flags=bicubic`,
      fit(late, grownBy),
      `setpts=PTS-round(${SIZE_CLOCK}/TB)`,
    ]);
  };
  /** Cut the grown layer back to its own size, about its middle. */
  const cropToOwnSize = (_late: TransitionMotion, grownBy: (side: string) => string) =>
    `crop=w=iw:h=ih:x='(${grownBy("ow")})/2':y='(${grownBy("oh")})/2'`;

  for (const m of motions) {
    if (m.type === "dissolve") {
      if (m.role === "in") {
        // Color-accurate 4:4:4 smooth S-curve crossfade.
        animateAlpha(m, cubic(progress(m, "T")));
      }
      continue;
    }

    if (m.type === "dip") {
      pipe(shiftedFade(m, `t=${m.role === "out" ? "out" : "in"}:color=${ffColor(m.color)}`));
      continue;
    }

    if (m.type === "slide") {
      if (m.role === "out") {
        // Subtle 18% depth dim as the incoming clip glides over the held outgoing clip.
        const e = cubic(progress(m, "T"));
        pipe([
          layerFormat,
          `geq=lum='p(X,Y)*(1-0.18*${e})':cb='p(X,Y)':cr='p(X,Y)':a='alpha(X,Y)':${layerWindow(m)}`,
        ]);
      }
      continue;
    }

    if (m.type === "whip") {
      // Speed-matched directional Gaussian motion blur ramped by sin^2(PI*p) to match the quintic velocity curve.
      const vertical = m.direction === "up" || m.direction === "down";
      const sigma = Math.max(3, Math.round((vertical ? H : W) / 26));
      blendGaussian(m, vertical ? 0.5 : sigma, vertical ? sigma : 0.5, true);
      continue;
    }

    if (m.type === "blur") {
      // Creamy optical Gaussian defocus across both clips + smooth S-curve crossfade.
      const sigma = Math.max(4, Math.round(Math.min(W, H) / 28));
      blendGaussian(m, sigma, sigma, false);
      if (m.role === "in") animateAlpha(m, cubic(progress(m, "T")));
      continue;
    }

    if (m.type === "zoom") {
      const zoomOut = m.direction === "out";
      const sigma = Math.max(3, Math.round(Math.min(W, H) / 36));
      if (m.role === "out") {
        if (zoomOut) {
          // True zoom-out (1.0 -> 0.70) with mirrored edge reflection so borders never show black bars.
          // Its alpha is mirrored with the picture, so what was see-through stays so.
          const pT = progress(m, "T");
          const s = `(1-0.30*pow(${pT},2.0))`;
          const ux = `((X-W/2)/${s}+W/2)`;
          const uy = `((Y-H/2)/${s}+H/2)`;
          const mx = `clip(if(lt(${ux},0),-${ux},if(gte(${ux},W),2*W-2-${ux},${ux})),0,W-1)`;
          const my = `clip(if(lt(${uy},0),-${uy},if(gte(${uy},H),2*H-2-${uy},${uy})),0,H-1)`;
          pipe([
            layerFormat,
            `geq=lum='p(${mx},${my})':cb='p(${mx},${my})':cr='p(${mx},${my})':a='alpha(${mx},${my})':${layerWindow(m)}`,
          ]);
        } else {
          // Zoom-in (1.0 -> 1.48) via bicubic scale + center crop: zero black edges.
          grownInMotion(m, p => `(1+0.48*pow(${p},2.2))`, cropToOwnSize);
        }
        blendGaussian(m, sigma, sigma, true);
      } else {
        // Incoming lands cleanly from 1.42 -> 1.0 with matching optical blur and tight midpoint blend.
        grownInMotion(m, p => `(1+0.42*pow(1-${p},2.2))`, cropToOwnSize);
        blendGaussian(m, sigma, sigma, true);
        animateAlpha(m, midRamp(m, 0.34, 0.66, "T"));
      }
      continue;
    }

    if (m.type === "spin") {
      // Dynamic overscan (1.0 -> 1.38) keeps rotated corners filled cleanly (zero black triangles).
      const dirSign = m.direction === "right" ? 1 : -1;
      const sigma = Math.max(3, Math.round(Math.min(W, H) / 34));
      // The turn takes the layer's own size out of the middle of the overscanned one.
      grownInMotion(m, p => `(1+0.38*sin(PI*${p}))`, late => {
        const eq = quintic(progress(late, "t"));
        const angle = m.role === "out" ? `(${dirSign * 0.38}*${eq})` : `(${-dirSign * 0.38}*(1-${eq}))`;
        return `rotate=a='${angle}':ow=iw:oh=ih:bilinear=1:${layerWindow(late)}`;
      });
      blendGaussian(m, sigma, sigma, true);
      if (m.role === "in") animateAlpha(m, midRamp(m, 0.36, 0.64, "T"));
      continue;
    }

    if (m.type === "wipe") {
      if (m.role === "in") {
        // Soft-feathered diagonal wipe reveal sweeping along direction (left sweeps right-to-left like push/slide).
        const e = cubic(progress(m, "T"));
        const front = `(${e}*1.28-0.14)`;
        let coord: string;
        if (m.direction === "right") coord = `((X/W)+0.14*(Y/H-0.5))`;
        else if (m.direction === "up") coord = `((1-Y/H)+0.14*(X/W-0.5))`;
        else if (m.direction === "down") coord = `((Y/H)+0.14*(X/W-0.5))`;
        else coord = `((1-X/W)+0.14*(Y/H-0.5))`;
        animateAlpha(m, `(${front}-${coord})/0.07+0.5`);
      }
      continue;
    }

    // With no footage under it (`hardCut`), the arriving picture has nothing to fade over: only the overlay plays.
    if (m.type === "light") {
      if (m.role === "in" && !m.hardCut) animateAlpha(m, cubic(progress(m, "T")));
      continue;
    }

    if (m.type === "burn") {
      if (m.role === "in" && !m.hardCut) animateAlpha(m, midRamp(m, 0.34, 0.66, "T"));
      continue;
    }

    if (m.type === "pack") {
      if (m.role === "in" && !m.hardCut) {
        const lumaMask = m.packMode === "luma" ? lumaMaskFor?.(m) : undefined;
        if (lumaMask) {
          // The matte scales the layer's own alpha and doesn't take its place, as `animateAlpha` does: alphamerge
          // alone made a see-through picture, rounded corners or a mask solid inside the matte until the pack ended.
          // For a picture with no transparency the product is the matte itself, so it is drawn as it was.
          const base = nextLabel("tpl");
          const own = nextLabel("tpw");
          const ownAlpha = nextLabel("tpx");
          const sized = nextLabel("tps");
          const under = nextLabel("tpu");
          const matte = nextLabel("tpm");
          const out = nextLabel("tpa");
          // The matte is made at the frame's size and the layer is the size its clip shows it: a clip shown smaller
          // or punched in takes the matte across its own picture. Two sizes would stop the render.
          const fit = `${lumaMask}${base}scale2ref=w=iw:h=ih:flags=bicubic${sized}${under}`;
          if (tenBit) {
            // alphaextract and alphamerge are eight-bit, so the planes go apart and together again (`repeatCoverageAlpha`).
            const u = nextLabel("tpc"), v = nextLabel("tpd"), deep = nextLabel("tpg");
            lines.push(`${cur}${layerFormat},extractplanes=y+u+v+a${base}${u}${v}${ownAlpha}`, fit, `${sized}format=gray10le${deep}`);
            lines.push(`${ownAlpha}${deep}blend=all_mode=multiply:${layerWindow(m)}${matte}`);
            lines.push(`${under}${u}${v}${matte}mergeplanes=0x00102030:yuva444p10le${out}`);
          } else {
            lines.push(`${cur}${layerFormat},split=2${base}${own}`, fit);
            lines.push(`${own}alphaextract${ownAlpha}`);
            lines.push(`${ownAlpha}${sized}blend=all_mode=multiply:${layerWindow(m)}${matte}`);
            lines.push(`${under}${matte}alphamerge=${layerWindow(m)}${out}`);
          }
          cur = out;
        } else if (m.packMode === "alpha") {
          // Cut hidden cleanly behind opaque midpoint of transparent swipe.
          animateAlpha(m, midRamp(m, 0.44, 0.56, "T"));
        } else {
          // Screen-blend overlay (light leaks / film burns) or fallback when pack file is missing.
          animateAlpha(m, midRamp(m, 0.30, 0.70, "T"));
        }
      }
      continue;
    }
  }

  return cur;
}

/**
 * Apply join-level overlays on top of the composited video stack (procedural light leaks, analog film burns,
 * and imported transparent `.mov` alpha or `.mp4` screen-blend transition packs).
 */
export function applyJoinOverlays(
  stackLabel: string,
  joins: readonly TransitionMotion[],
  W: number,
  H: number,
  nextLabel: (prefix: string) => string,
  lines: string[],
  packOverlayFor?: (m: TransitionMotion) => { label: string; mode: "alpha" | "screen" } | undefined,
  tenBit = false,
  named = true,
): string {
  let stack = stackLabel;
  const rgb = tenBit ? "format=gbrp10le" : "format=gbrp";
  // Out of RGB in the stack's own matrix. Left open, FFmpeg takes the pack file's: BT.601 for one that names none.
  const yuv = tenBit ? "scale=out_color_matrix=bt2020:out_range=tv,format=yuv420p10le"
    : (named ? "scale=out_color_matrix=bt709:out_range=tv," : "") + "format=yuv420p";
  /** A brightness from 0 to 255, as geq takes it at this depth. */
  const level = (value: number) => fnum(tenBit ? value * 1023 / 255 : value);
  for (const m of joins) {
    if (m.type === "light") {
      // Sweeping warm golden-amber organic light leak composited in true planar RGB (gbrp) with screen blend.
      const base = nextLabel("lb");
      const src = nextLabel("ls");
      const glow = nextLabel("lg");
      const out = nextLabel("lo");
      const p = progress(m, "T");
      const e = cubic(p);
      const b = bell(m, "T", false);
      const cx = `(0.18+0.64*${e})`;
      const dist = `(pow(X/W-${cx},2)+pow(Y/H-0.44,2))`;
      lines.push(`${stack}${rgb},split=2${base}${src}`);
      lines.push(
        `${src}geq=r='clip(${level(255)}*${b}*exp(-3.6*${dist}),0,${level(255)})':g='clip(${level(204)}*${b}*exp(-4.6*${dist}),0,${level(255)})':b='clip(${level(118)}*${b}*exp(-6.8*${dist}),0,${level(255)})':${activeWindow(m)}${glow}`,
      );
      lines.push(`${base}${glow}blend=all_mode=screen:${activeWindow(m)},${yuv}${out}`);
      stack = out;
      continue;
    }

    if (m.type === "burn") {
      // Sweeping crimson-amber-white analog film burn flare wave composited in true planar RGB (gbrp) with screen blend.
      const base = nextLabel("fb");
      const src = nextLabel("fs");
      const flare = nextLabel("ff");
      const out = nextLabel("fo");
      const p = progress(m, "T");
      const e = cubic(p);
      const b = bell(m, "T", false);
      const sweep = `(-0.15+1.30*${e})`;
      const u = `(X/W+0.22*(Y/H-0.5)-${sweep})`;
      const core = `exp(-26*pow(${u},2))`;
      const halo = `exp(-7*pow(${u},2))`;
      lines.push(`${stack}${rgb},split=2${base}${src}`);
      lines.push(
        `${src}geq=r='clip(${level(255)}*${b}*(0.92*${halo}+0.35*${core}),0,${level(255)})':g='clip(${level(255)}*${b}*(0.42*${halo}+0.58*${core}),0,${level(255)})':b='clip(${level(255)}*${b}*(0.10*${halo}+0.42*${core}),0,${level(255)})':${activeWindow(m)}${flare}`,
      );
      lines.push(`${base}${flare}blend=all_mode=screen:${activeWindow(m)},${yuv}${out}`);
      stack = out;
      continue;
    }

    if (m.type === "pack" && (m.packMode === "alpha" || m.packMode === "screen")) {
      const pack = packOverlayFor?.(m);
      if (!pack) continue;
      if (pack.mode === "alpha") {
        const out = nextLabel("po");
        lines.push(`${stack}${pack.label}overlay=x=0:y=0:eof_action=pass:${activeWindow(m)}${tenBit ? ":format=yuv420p10" : ""}${out}`);
        stack = out;
      } else {
        const base = nextLabel("psb");
        const out = nextLabel("pso");
        lines.push(`${stack}${rgb}${base}`);
        lines.push(`${base}${pack.label}blend=all_mode=screen:shortest=0:eof_action=pass:${activeWindow(m)},${yuv}${out}`);
        stack = out;
      }
      continue;
    }
  }
  return stack;
}

/** What to add to the layer's overlay position for its moves, as expressions of the output time `t`. */
export function motionOffsets(motions: readonly TransitionMotion[], width: number, height: number): { x: string; y: string } {
  const xs: string[] = [], ys: string[] = [];
  for (const m of motions) {
    if (m.type !== "push" && m.type !== "whip" && m.type !== "slide") continue;
    // A slide moves only the picture arriving; the one leaving stays put under it.
    if (m.type === "slide" && m.role === "out") continue;
    const e = eased(m);
    // "left" carries the picture to the left: the leaving one goes off to the left, the arriving one comes in from the right.
    const travel = m.role === "out" ? `(-${e})` : `(1-${e})`;
    const sign = m.direction === "left" || m.direction === "up" ? 1 : -1;
    const size = m.direction === "left" || m.direction === "right" ? width : height;
    (m.direction === "left" || m.direction === "right" ? xs : ys).push(`${sign * size}*${travel}`);
  }
  return { x: xs.join("+"), y: ys.join("+") };
}
