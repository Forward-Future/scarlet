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

/**
 * How many seconds of its clock a slow fade takes for each step of its strength (`dimmedBy`), and where in them a picture's
 * own time starts. A clock may run for half of it, seventeen hours.
 */
const FADE_STEP = 131_072, FADE_START = FADE_STEP / 64;

/**
 * Multiply a layer's alpha by `strength`, 0 to 1 worked out from each picture's time `T`, in so many steps.
 * `geq` works a formula out for every pixel of every plane: 0.7 s for each picture of a 4K dissolve. `fade` multiplies whole
 * pictures in a few milliseconds, but only in a straight line over time. So each picture is moved to the time at which a
 * very slow fade has the strength wanted, with its own time in what is left over, and is given that back after it. On
 * an opaque layer every value is the one that the formula gave.
 */
function dimmedBy(strength: string, steps: number): string[] {
  const step = `round(${FADE_STEP}/TB)`, start = `round(${FADE_START}/TB)`;
  return [
    // On a clock that ticks more often than a million times a second the numbers would grow past what `fade` can hold.
    "settb='if(lt(intb,9e-7),AVTB,intb)'",
    `setpts='PTS+floor(${steps}*${strength})*${step}+${start}'`,
    // It never gets to its end: a fade that has ended stays at full strength, also where the strength goes down again.
    `fade=t=in:alpha=1:st=0:d=${(steps + 0.5) * FADE_STEP}`,
    `setpts='mod(PTS,${step})-${start}'`,
  ];
}

/** The size to blur a layer at: with this much blur nothing is lost in one so much smaller, and it takes a fraction of the time. */
const smallerBy = (sigma: number) => { let by = 1; while (sigma / (by * 2) >= 9) by *= 2; return by; };

/**
 * Steps on a layer made smaller in one direction, which gets its size back after them. Only the layer knows what that is, and
 * keeps it in the shape of its pixels meanwhile (`inBlocks` in effects.ts).
 */
const narrowed = (width: string, steps: string, shrink = "area", grow = "bilinear") =>
  `setsar=1,scale=w='${width}':h=ih:flags=${shrink},${steps},scale=w='round(iw*sar)':h=ih:flags=${grow},setsar=1`;
const lowered = (height: string, steps: string) =>
  `setsar=1,scale=w=iw:h='${height}':flags=area,${steps},scale=w=iw:h='round(ih/sar)':flags=bilinear,setsar=1`;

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
const spanOf = (m: TransitionMotion, lead = FRAME_SLACK, tVar: "t" | "T" = "t") => `gte(${tVar},${fnum(m.start - lead)})*lt(${tVar},${fnum(m.end - FRAME_SLACK)})`;
const activeWindow = (m: TransitionMotion) => `enable='${spanOf(m)}'`;

/**
 * The span on a layer, whose pictures keep their own times. The first is put where the transition starts, rounded down to
 * a tick of its recording's clock (a 600th of a second on a phone), so it can come before the start as written, and for
 * that one frame the next picture showed whole. The arriving picture has none before its transition: its guard opens early.
 */
const layerSpan = (m: TransitionMotion, tVar: "t" | "T" = "t") => spanOf(m, m.role === "in" ? 1 : FRAME_SLACK, tVar);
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
  /** The layer's own size, where it is certain. */
  size?: { width: number; height: number },
  /** The layer can turn out smaller than that: it gets clear margins then, as stretching it would change its shape. */
  smaller = false,
): string {
  if (!motions.length) return inLabel;
  let cur = inLabel;
  // An HDR picture keeps its ten bits: in eight, a sky shows bands from the join to the end of its section.
  const plain = tenBit ? "yuva420p10le" : "yuva420p", full = tenBit ? "yuva444p10le" : "yuva444p";
  const layerFormat = `format=${full}`, top = tenBit ? 1023 : 255;
  // A step that puts two pictures together needs them the same size, so the layer is brought to it: it has it already.
  const sized = size && size.width >= 64 && size.height >= 64 ? size : undefined;
  const toOwnSize = sized ? `scale=w=${sized.width}:h=${sized.height}` : "";
  const inOwnSize = (format: string) => !sized ? format
    : smaller ? `${format},pad=w=${sized.width}:h=${sized.height}:x=(ow-iw)/2:y=(oh-ih)/2:color=black@0` : `${toOwnSize},${format}`;
  const own = sized ? inOwnSize(`format=${plain}`) : layerFormat;

  const pipe = (filters: string[]) => {
    if (!filters.length) return;
    const out = nextLabel("tm");
    lines.push(`${cur}${filters.join(",")}${out}`);
    cur = out;
  };

  /** Blend a Gaussian-blurred copy over the sharp stream using a smooth bell curve (zero pop-in, zero box artifacts). */
  const blendGaussian = (m: TransitionMotion, sigmaX: number, sigmaY: number, squared = true) => {
    const sLbl = nextLabel("ts"), bLbl = nextLabel("tb"), wLbl = nextLabel("tw"), bdLbl = nextLabel("tbd"), mLbl = nextLabel("tm"), out = nextLabel("tmb");
    const weight = bell(m, "T", squared);
    const blur = (x: number, y: number) => `gblur=sigma=${fnum(x)}:sigmaV=${fnum(y)}:steps=2:${layerWindow(m)}`;
    lines.push(`${cur}${own},split=3${sLbl}${bLbl}${wLbl}`);
    // How much of the blurred picture shows is the same all over it, but `blend` worked that out for every pixel, at a second a
    // picture in 4K. A third picture with that one value everywhere, made from a few pixels, tells `maskedmerge` instead.
    const value = `'${top}*${weight}'`, even = `geq=lum=${value}:cb=${value}:cr=${value}:a=${value}:i=nearest`;
    const byX = smallerBy(sigmaX), byY = smallerBy(sigmaY);
    if (sized) {
      const width = Math.ceil(sized.width / byX), height = Math.ceil(sized.height / byY);
      lines.push(`${bLbl}scale=w=${width}:h=${height}:flags=area,${layerFormat},${blur(sigmaX * width / sized.width, sigmaY * height / sized.height)},${toOwnSize}:flags=bilinear,format=${plain}${bdLbl}`);
      lines.push(`${wLbl}crop=w=16:h=16:x=0:y=0,${even},${toOwnSize}:flags=neighbor${mLbl}`);
    } else {
      // Across and down one after the other, each with next to no blur in the other direction.
      const across = byX > 1 && narrowed(`max(16,ceil(iw/${byX}))`, blur(sigmaX / byX, byY > 1 ? 0.1 : sigmaY));
      const down = byY > 1 && lowered(`max(16,ceil(ih/${byY}))`, blur(byX > 1 ? 0.1 : sigmaX, sigmaY / byY));
      lines.push(`${bLbl}${[across, down].filter(Boolean).join(",") || blur(sigmaX, sigmaY)}${bdLbl}`);
      lines.push(`${wLbl}${narrowed("16", even, "neighbor", "neighbor")}${mLbl}`);
    }
    lines.push(`${sLbl}${bdLbl}${mLbl}maskedmerge=${layerWindow(m)}${out}`);
    cur = out;
  };

  /**
   * Smoothly animate alpha of an incoming layer inside the transition window. The layer's own alpha is scaled,
   * not replaced: a see-through picture, rounded corners or a mask stay as they are while it arrives.
   */
  const animateAlpha = (m: TransitionMotion, alphaExpr01: string) => {
    pipe([`format=${plain}|${full}`, ...dimmedBy(`if(${layerSpan(m, "T")},clip(${alphaExpr01},0,1),1)`, top)]);
  };

  /**
   * Grow the layer about its own middle by `factor` (of the motion's progress) inside the motion, and leave it at
   * its own size outside it: a clip shown smaller or larger than the frame stays the size it is shown. It is cut back
   * to the layer's own size, or to `inside`, the middle of a larger one. `first` is what is done to it before it grows,
   * given the motion on the clock these stages run on.
   *
   * FFmpeg 8.1 tells the steps after it the size of every picture: a cut reads the grown size as `iw`, and most others
   * refuse the picture. The other versions know the first picture's size alone. So nothing but a cut follows, and its size
   * is a number, or is read from the shape of the pixels, which keeps it in one direction at a time (`narrowed`).
   */
  const grownInMotion = (m: TransitionMotion, factor: (p: string) => string,
    { first, inside, whole = "trunc" }: { first?: (late: TransitionMotion) => string; inside?: { width: number; height: number; x: number; y: number }; whole?: string } = {}) => {
    const late = { ...m, start: m.start + SIZE_CLOCK, end: m.end + SIZE_CLOCK };
    const f = `if(${layerSpan(late)},${factor(progress(late, "t"))},1)`;
    // By a multiple of four, so half of it is a whole chroma sample and the middle stays where it was.
    const grownBy = (side: string | number) => `${whole}(${side}*(${f}-1)/4)*4`;
    const at = inside ?? (sized && !smaller ? { ...sized, x: 0, y: 0 } : undefined);
    const larger = at && { width: at.width + 2 * at.x, height: at.height + 2 * at.y };
    pipe([
      `setpts=PTS+round(${SIZE_CLOCK}/TB)`,
      ...(first ? [first(late)] : []),
      ...(at && larger ? [
        `scale=w='iw+${grownBy("iw")}':h='ih+${grownBy("ih")}':eval=frame:flags=bicubic`,
        `crop=w=${at.width}:h=${at.height}:x='(${2 * at.x}+${grownBy(larger.width)})/2':y='(${2 * at.y}+${grownBy(larger.height)})/2'`,
      ] : [
        "setsar=1", `scale=w='iw+${grownBy("iw")}':h=ih:eval=frame:flags=bicubic`, `crop=w='round(iw*sar)':h=ih:x='(${grownBy("ow")})/2':y=0`,
        "setsar=1", `scale=w=iw:h='ih+${grownBy("ih")}':eval=frame:flags=bicubic`, `crop=w=iw:h='round(ih/sar)':x=0:y='(${grownBy("oh")})/2'`, "setsar=1",
      ]),
      `setpts=PTS-round(${SIZE_CLOCK}/TB)`,
    ]);
  };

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
        // The fade dims only the alpha of a picture, so its brightness takes that place meanwhile.
        const e = cubic(progress(m, "T")), turned = `mergeplanes=0x03010200:${plain}`;
        pipe([`format=${plain}`, turned, ...dimmedBy(`if(${layerSpan(m, "T")},1-0.18*${e},1)`, 1023), turned]);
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
        if (zoomOut && sized) {
          // The same as the formula below on a layer whose size is certain, in a tenth of the time: with its own mirror image
          // around it, it is drawn smaller and cut back to its size. An even number of pixels on every side: with colours at half
          // size a picture can't be placed anywhere else, and a black line would show where it meets its mirror image.
          const room = (side: number) => 2 * Math.ceil(side * 0.15 / 0.7 / 2 + 1);
          const x = room(sized.width), y = room(sized.height);
          pipe([own, `pad=w=${sized.width + 2 * x}:h=${sized.height + 2 * y}:x=${x}:y=${y}`, `fillborders=left=${x}:right=${x}:top=${y}:bottom=${y}:mode=reflect`]);
          grownInMotion(m, p => `(1-0.30*pow(${p},2.0))`, { inside: { ...sized, x, y }, whole: "round" });
        } else if (zoomOut) {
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
          grownInMotion(m, p => `(1+0.48*pow(${p},2.2))`);
        }
        blendGaussian(m, sigma, sigma, true);
      } else {
        // Incoming lands cleanly from 1.42 -> 1.0 with matching optical blur and tight midpoint blend.
        grownInMotion(m, p => `(1+0.42*pow(1-${p},2.2))`);
        blendGaussian(m, sigma, sigma, true);
        animateAlpha(m, midRamp(m, 0.34, 0.66, "T"));
      }
      continue;
    }

    if (m.type === "spin") {
      // Dynamic overscan (1.0 -> 1.38) keeps rotated corners filled cleanly (zero black triangles).
      const dirSign = m.direction === "right" ? 1 : -1;
      const sigma = Math.max(3, Math.round(Math.min(W, H) / 34));
      // It turns at its own size and grows then, which takes the corners it lost out of the picture again.
      grownInMotion(m, p => `(1+0.38*sin(PI*${p}))`, { first: late => {
        const eq = quintic(progress(late, "t"));
        const angle = m.role === "out" ? `(${dirSign * 0.38}*${eq})` : `(${-dirSign * 0.38}*(1-${eq}))`;
        return `rotate=a='${angle}':ow=iw:oh=ih:bilinear=1:${layerWindow(late)}`;
      } });
      blendGaussian(m, sigma, sigma, true);
      if (m.role === "in") animateAlpha(m, midRamp(m, 0.36, 0.64, "T"));
      continue;
    }

    if (m.type === "wipe") {
      if (m.role === "in") {
        // Soft-feathered diagonal wipe reveal sweeping along direction (left sweeps right-to-left like push/slide).
        const e = cubic(progress(m, "T"));
        const front = `(${e}*1.28-0.14)`;
        // The edge is wide and even, so it is worked out for a few pixels and grown to the layer's size.
        const by = Math.max(1, 2 ** Math.floor(Math.log2((sized?.width ?? W) / 480)));
        const x = by > 1 ? `((X+${fnum(0.5 - 0.5 / by)})/W)` : "X/W", y = by > 1 && sized ? `((Y+${fnum(0.5 - 0.5 / by)})/H)` : "Y/H";
        let coord: string;
        if (m.direction === "right") coord = `(${x}+0.14*(${y}-0.5))`;
        else if (m.direction === "up") coord = `((1-${y})+0.14*(${x}-0.5))`;
        else if (m.direction === "down") coord = `(${y}+0.14*(${x}-0.5))`;
        else coord = `((1-${x})+0.14*(${y}-0.5))`;
        // Multiplied by a picture that is white in every plane but its alpha, the layer keeps its colours.
        const layer = nextLabel("tl"), edge = nextLabel("te"), shape = nextLabel("tm"), out = nextLabel("tw");
        lines.push(`${cur}${own},split=2${layer}${edge}`);
        const drawn = `geq=lum=${top}:cb=${top}:cr=${top}:a='${top}*clip((${front}-${coord})/0.07+0.5,0,1)':i=nearest:${layerWindow(m)}`;
        lines.push(`${edge}${sized ? `crop=w=${Math.ceil(sized.width / by)}:h=${Math.ceil(sized.height / by)}:x=0:y=0,${drawn},${toOwnSize}:flags=bilinear`
          : by > 1 ? narrowed(`max(16,ceil(iw/${by}))`, drawn, "neighbor") : drawn}${shape}`);
        lines.push(`${layer}${shape}blend=all_mode=multiply:${layerWindow(m)}${out}`);
        cur = out;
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
          // Where its size isn't certain FFmpeg reads it from the layer, which FFmpeg 7.0 could wait for for ever.
          const fit = toOwnSize ? `${lumaMask}${toOwnSize}:flags=bicubic${sized};${base}null${under}` : `${lumaMask}${base}scale2ref=w=iw:h=ih:flags=bicubic${sized}${under}`;
          const layer = `${cur}${inOwnSize(layerFormat)}`;
          if (tenBit) {
            // alphaextract and alphamerge are eight-bit, so the planes go apart and together again (`repeatCoverageAlpha`).
            const u = nextLabel("tpc"), v = nextLabel("tpd"), deep = nextLabel("tpg");
            lines.push(`${layer},extractplanes=y+u+v+a${base}${u}${v}${ownAlpha}`, fit, `${sized}format=gray10le${deep}`);
            lines.push(`${ownAlpha}${deep}blend=all_mode=multiply:${layerWindow(m)}${matte}`);
            lines.push(`${under}${u}${v}${matte}mergeplanes=0x00102030:yuva444p10le${out}`);
          } else {
            lines.push(`${layer},split=2${base}${own}`, fit);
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
): string {
  let stack = stackLabel;
  const rgb = tenBit ? "format=gbrp10le" : "format=gbrp";
  // Out of RGB in the stack's own matrix. Left open, FFmpeg takes the pack file's: BT.601 for one that names none.
  const yuv = tenBit ? "scale=out_color_matrix=bt2020:out_range=tv,format=yuv420p10le" : "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p";
  /** A brightness from 0 to 255, as geq takes it at this depth. */
  const level = (value: number) => fnum(tenBit ? value * 1023 / 255 : value);
  // Light has no edges, so it is worked out for a few pixels and grown to the canvas: for every pixel of a 4K picture it took seconds.
  const by = 2 ** Math.max(0, Math.floor(Math.log2(Math.min(W, H) / 135)));
  const few = `crop=w=${Math.ceil(W / by)}:h=${Math.ceil(H / by)}:x=0:y=0,`, grown = `,scale=w=${W}:h=${H}:flags=bilinear`;
  const x = `((X+0.5)/W-${fnum(0.5 / W)})`, y = `((Y+0.5)/H-${fnum(0.5 / H)})`;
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
      const dist = `(pow(${x}-${cx},2)+pow(${y}-0.44,2))`;
      lines.push(`${stack}${rgb},split=2${base}${src}`);
      lines.push(
        `${src}${few}geq=r='clip(${level(255)}*${b}*exp(-3.6*${dist}),0,${level(255)})':g='clip(${level(204)}*${b}*exp(-4.6*${dist}),0,${level(255)})':b='clip(${level(118)}*${b}*exp(-6.8*${dist}),0,${level(255)})':${activeWindow(m)}${grown}${glow}`,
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
      const u = `(${x}+0.22*(${y}-0.5)-${sweep})`;
      const core = `exp(-26*pow(${u},2))`;
      const halo = `exp(-7*pow(${u},2))`;
      lines.push(`${stack}${rgb},split=2${base}${src}`);
      lines.push(
        `${src}${few}geq=r='clip(${level(255)}*${b}*(0.92*${halo}+0.35*${core}),0,${level(255)})':g='clip(${level(255)}*${b}*(0.42*${halo}+0.58*${core}),0,${level(255)})':b='clip(${level(255)}*${b}*(0.10*${halo}+0.42*${core}),0,${level(255)})':${activeWindow(m)}${grown}${flare}`,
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
