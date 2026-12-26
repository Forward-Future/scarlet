import { totalmem } from "node:os";
import type { Grade, MediaAsset } from "@scarlet/timeline";

// The selection is computed from the source, before any of the correction. A LUT alone can
// lose a narrow hue or luma interval entirely if the interval falls between its grid points.
const R = "ld(0)", G = "ld(1)", B = "ld(2)", V = "ld(3)", D = "ld(4)", H = "ld(5)";
const Y = `(0.2126*${R}+0.7152*${G}+0.0722*${B})`;
const S = `if(${V},${D}/${V},0)`;
const rgb = "st(0,r(X,Y)/65535);st(1,g(X,Y)/65535);st(2,b(X,Y)/65535)";
const chroma = `st(3,max(${R},max(${G},${B})));st(4,${V}-min(${R},min(${G},${B})))`;
const sector = `if(eq(${R},${V}),(${G}-${B})/${D},if(eq(${G},${V}),2+(${B}-${R})/${D},4+(${R}-${G})/${D}))`;
const hue = `st(5,if(${D},mod(360+60*${sector},360),0))`;

function edge(distance: string, softness: number) {
  if (!softness) return `lte(${distance},1)`;
  return `(st(6,clip((1-(${distance}))/${softness},0,1));ld(6)*ld(6)*(3-2*ld(6)))`;
}

function hueDistance(center: number, width: number) {
  const delta = `abs(${H}-${center})`;
  return `min(${delta},360-${delta})/${width}`;
}

function hueWeight(center: number, width: number, softness: number) {
  return `if(${D},${edge(hueDistance(center, width), softness)},0)`;
}

type Qualifier = NonNullable<Grade["qualifier"]>;

/** The weight of a saturation or luma within its limits. */
function rangeWeight(value: string, limits: number[], fade: number) {
  const lo = limits[0]!, hi = limits[1]!;
  if (lo === 0 && hi === 1) return "1";
  const normalized = `(2*${value}-${lo}-${hi})/${hi-lo}`;
  return edge(lo === 0 ? normalized : hi === 1 ? `-(${normalized})` : `abs(${normalized})`, fade);
}

/** The selection as one formula for every pixel: exact, and many times slower than the rest of a grade. */
function qualifierFormula(q: Qualifier, mix: number) {
  const fade = q.softness ?? .2;
  const setup = [rgb, ...(q.hue !== undefined || q.saturation ? [chroma] : []), ...(q.hue !== undefined ? [hue] : [])];
  const factors = [
    ...(q.hue !== undefined ? [hueWeight(q.hue, q.width!, fade)] : []),
    ...(q.saturation ? [rangeWeight(S, q.saturation, fade)] : []),
    ...(q.luma ? [rangeWeight(Y, q.luma, fade)] : []),
  ].join("*");
  // geq computes only the red plane, then extractplanes gives a 16-bit grayscale weight.
  const expr = [...setup, `${65535 * mix}*(${q.invert ? "1-" : ""}${factors})`].join(";");
  // A picture with transparency keeps it here: FFmpeg 9 loses half of some rows when it only drops that. One without
  // still takes the layout without.
  return `scale=iw:ih,format=gbrp16le|gbrap16le,geq=r='${expr}':g=0:b=0:a=0:i=nearest,extractplanes=r`;
}

/** Whether the limits leave anything out. */
const limited = (limits: number[] | undefined) => !!limits && !(limits[0] === 0 && limits[1] === 1);

/**
 * The most the steps of `qualifierSteps` can move a weight from the formula's, in 65535ths. A hue is measured to within
 * 30/65535 of a degree, a saturation to within 0.5/65535 and a luma to within 0.65/65535. A soft edge climbs at most 1.5
 * times as fast as a straight one. The weights themselves are rounded by up to 3.
 */
function furthestOff(q: Qualifier) {
  const half = (limits: number[]) => (limits[1]! - limits[0]!) / 2;
  return 3 + 1.5 / (q.softness ?? .2) * ((q.hue === undefined ? 0 : 30 / q.width!)
    + (limited(q.saturation) ? 0.5 / half(q.saturation!) : 0) + (limited(q.luma) ? 0.65 / half(q.luma!) : 0));
}

// Three quarters of a level of a ten-bit picture's 1023, so the corrected picture stays within one level.
const CLOSE_ENOUGH = 48;

/** The six orders of the channels, brightest first, and the hue as the middle one goes from the darkest (0) to the brightest (1). */
const SECTORS = [["r", "g", "b", "60*F"], ["g", "r", "b", "120-60*F"], ["g", "b", "r", "120+60*F"],
  ["b", "g", "r", "240-60*F"], ["b", "r", "g", "240+60*F"], ["r", "b", "g", "mod(360-60*F,360)"]] as const;

/**
 * The selection from steps over whole planes and tables of one value, each of which FFmpeg does in a pass of its own.
 * Every FFmpeg since 5.1 has to draw the same, so two of its steps are kept away from: `blend`'s own division, which
 * overflows on bright samples in some builds, and a `threshold` whose answer matters where both sides are equal, which
 * changed in 6.0. The divisions are short sums instead.
 */
function qualifierSteps(q: Qualifier, mix: number, tag: string) {
  const fade = q.softness ?? .2;
  const lines: string[] = [], uses = new Map<string, number>();
  let planes = 0;
  const plane = () => `[${tag}q${planes++}]`;
  /** Reads a plane. One that is read more than once is split at the end. */
  const read = (name: string) => {
    const n = uses.get(name) ?? 0;
    uses.set(name, n + 1);
    return `${name.slice(0, -1)}u${n}]`;
  };
  const step = (filter: string, ...from: string[]) => {
    const to = plane();
    lines.push(`${from.map(read).join("")}${filter}${to}`);
    return to;
  };
  const blend = (mode: string, a: string, b: string) => step(`blend=all_mode=${mode}`, a, b);
  /**
   * `a / b` from `from` to 65535, or 0 where `b` is. FFmpeg's threads can share the sum, so it can't store anything, and
   * it drops the fraction of what it gives.
   */
  const ratio = (a: string, b: string, from: number) => step(`blend=all_expr='if(B,min(65535,${65535 - from}*A/B+${from + .5}),0)'`, a, b);

  const [wantHue, wantSaturation, wantLuma] = [q.hue !== undefined, limited(q.saturation), limited(q.luma)];
  const several = [wantHue, wantSaturation, wantLuma].filter(Boolean).length > 1;
  // Half of the finished weight. `lut` holds a gray plane to 65280, so the two halves are added at the end.
  const half = (weight: string) => `round(${65535 * mix}*(${q.invert ? "1-" : ""}${weight})/2)`;
  // blend multiplies in 32 bits with a sign: 46340 squared is the most that fits.
  const table = (weight: string) => `lut=c0='${several ? `round(46340*${weight})` : half(weight)}'`;
  const weights: string[] = [];
  const [r, g, b] = [plane(), plane(), plane()], channel = { r, g, b };
  if (wantLuma) {
    // Red and blue are mixed first: their rounding then counts for little. Both mixes drop half a step on average.
    const mixed = (share: number, a: string, b: string) => step(`blend=all_mode=normal:all_opacity=${share}`, a, b);
    const luma = mixed(0.2848, mixed(0.2126 / 0.2848, r, b), g);
    weights.push(step(table(rangeWeight("((val+0.6424)/65535)", q.luma!, fade)), luma));
  }
  // A sector spans 60 degrees. One that ends before the selection begins is left out.
  const sectors = wantHue ? SECTORS.map((_, i) => Math.abs((30 + 60 * i - q.hue! + 540) % 360 - 180) < 30 + q.width!) : [];
  const alone = sectors.filter(Boolean).length === 1;
  let bottom!: string, spread!: string, less!: string, more!: string;
  if (wantSaturation || wantHue && !alone) {
    [more, less] = [blend("lighten", r, g), blend("darken", r, g)];
    const top = blend("lighten", more, b);
    bottom = blend("darken", less, b);
    spread = blend("subtract", top, bottom);
    if (wantSaturation) weights.push(step(table(rangeWeight("(val/65535)", q.saturation!, fade)), ratio(spread, top, 0)));
  }
  if (wantHue) {
    /** The weights in one order of the channels. A gray has no hue: 0 is kept for it. */
    const order = (i: number, part: string) =>
      step(table(`if(val,st(5,${SECTORS[i]![3].replace("F", "((val-1)/65534)")});${edge(hueDistance(q.hue!, q.width!), fade)},0)`), part);
    if (alone) {
      // The selection ends within one order of the channels. Any other order comes out as one of its two ends, where the
      // weight is 0, so nothing has to be told apart.
      const i = sectors.indexOf(true), [first, second, last] = SECTORS[i]!;
      const above = (name: "r" | "g" | "b") => blend("subtract", channel[name], channel[last]);
      weights.push(order(i, ratio(above(second), above(first), 1)));
    } else {
      const middle = blend("lighten", less, blend("darken", more, b));
      const part = ratio(blend("subtract", middle, bottom), spread, 1);
      let none: string | undefined;
      const nothing = () => none ??= step(table("0"), part);
      const [rgb, grb, gbr, bgr, brg, rbg] = sectors.map((selected, i) => selected ? order(i, part) : undefined);
      // Two channels alike have the same hue in either order, so it doesn't matter which side `threshold` takes them to.
      const larger = (a: string, b: string, first: string | undefined, second: string | undefined) =>
        first || second ? step("threshold", a, b, second ?? nothing(), first ?? nothing()) : undefined;
      weights.push(larger(r, g, larger(g, b, rgb, larger(r, b, rbg, brg)), larger(r, b, grb, larger(g, b, gbr, bgr)))!);
    }
  }
  let full = 46340;
  const product = weights.reduce((a, b) => {
    full = Math.floor(full * 46340 / 65535);
    return blend("multiply", a, b);
  });
  const halves = several ? step(`lut=c0='${half(`min(1,val/${full})`)}'`, product) : product;
  // The two halves of a full weight are 32768 each. The sum stops at 65535.
  lines.push(`${read(halves)}${read(halves)}blend=all_mode=addition,format=gray16le`);
  const splits = [...uses].map(([name, n]) => `${name}${n > 1 ? `split=${n}` : "null"}${Array.from({ length: n }, (_, i) => `${name.slice(0, -1)}u${i}]`).join("")}`);
  // A picture with transparency keeps it here: FFmpeg 9 loses half of some rows when it only drops that.
  return [`scale=iw:ih,format=gbrp16le|gbrap16le,extractplanes=r+g+b${r}${g}${b}`, ...splits, ...lines].join(";");
}

/**
 * The steps hold on to more pictures than the formula does: up to 0.7 GB more for a job in 4K. Three such jobs could
 * then fill a computer with 8 GB, which keeps the formula. From 12 GB up, Scarlet runs no more jobs than leave 3 GB for
 * each. A recording of more than ten million pixels, which is graded at its own size, needs as much more memory. This
 * goes by the memory a computer has, never by what is free, so every section of a video is drawn alike.
 */
const roomForSteps = (pixels: number) => totalmem() >= 11 * 1024 ** 3 * Math.max(1, pixels / 1e7);

/** What a recording counts for in `takesSteps`: the same for its sections' names as when they are drawn, from a preview copy too. */
export const pixelsOf = (asset: MediaAsset | undefined) => (asset?.width ?? 0) * (asset?.height ?? 0);

/** Whether `qualifierPlane` takes the whole-plane steps for this range in a video. `pixels` are the recording's, where there is one. */
export function takesSteps(q: Qualifier, pixels = 0) {
  return roomForSteps(pixels) && (q.hue !== undefined || limited(q.saturation) || limited(q.luma)) && furthestOff(q) <= CLOSE_ENOUGH;
}

/**
 * A 16-bit gray plane of how much of the correction each pixel gets. The formula works it out exactly but slowly, so
 * the whole-plane steps stand in wherever they can be shown to give the same picture to within a level, on a computer
 * with the memory for them. A hard edge or a very narrow range, where the smallest difference in a color can select a
 * pixel or not, keeps the formula. So does a single picture of under a million pixels, which is drawn sooner than the
 * tables are made. A video never does for its size, so all its sections agree.
 */
export function qualifierPlane(q: Qualifier, mix: number, tag: string, singlePixels = Infinity, sourcePixels?: number) {
  return takesSteps(q, sourcePixels) && singlePixels >= 1_000_000 ? qualifierSteps(q, mix, tag) : qualifierFormula(q, mix);
}

/** A 33-point cube has about two degrees between adjacent saturated hue samples, and farther
 * between unsaturated ones. Evaluate narrow bands on the actual pixels when a LUT might miss one. */
export function fineHueFilter(grade: Grade): string | undefined {
  const bands = grade.hues;
  if (grade.matte || !bands?.some(b => b.width < 6)) return;
  // Match gradePixel: accumulate all bands against one hue, rotate once, restore the original
  // luma plus each requested adjustment, then apply global saturation.
  const steps = [rgb, chroma, hue, "st(7,0)", "st(8,1)", "st(9,0)"];
  for (const band of bands) {
    steps.push(`st(6,${hueWeight(band.hue, band.width, band.softness ?? .2)})`);
    if (band.shift) steps.push(`st(7,ld(7)+ld(6)*${band.shift})`);
    if (band.saturation !== undefined) steps.push(`st(8,ld(8)*(1+ld(6)*${band.saturation - 1}))`);
    if (band.luminance) steps.push(`st(9,ld(9)+ld(6)*${band.luminance})`);
  }
  steps.push(`st(9,${Y}+ld(9)*${S})`, `st(5,mod(360+mod(${H}+ld(7),360),360)/60)`);
  for (const [i, offset] of [5, 3, 1].entries()) {
    steps.push(`st(6,mod(${offset}+${H},6))`, `st(${i},${V}-${D}*clip(min(ld(6),4-ld(6)),0,1))`);
  }
  steps.push(`st(6,${Y})`);
  for (let i = 0; i < 3; i++) steps.push(`st(${i},clip(ld(9)+(ld(${i})-ld(6))*ld(8),0,1))`);
  const setup = steps.join(";");
  const channel = (c: string) => `'${setup};65535*clip(${Y}+(${c}-${Y})*${grade.saturation ?? 1},0,1)'`;
  return `geq=r=${channel(R)}:g=${channel(G)}:b=${channel(B)}:a='alpha(X,Y)':i=nearest`;
}
