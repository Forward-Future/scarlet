import type { Grade } from "@scarlet/timeline";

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

function hueWeight(center: number, width: number, softness: number) {
  const delta = `abs(${H}-${center})`;
  return `if(${D},${edge(`min(${delta},360-${delta})/${width}`, softness)},0)`;
}

type Qualifier = NonNullable<Grade["qualifier"]>;

// How far a quick test stays from where the formula changes, in the numbers a channel is stored in (0 to 65535). It is
// far more than rounding moves the formula, which itself decides every color that close to an edge.
const NEAR = 0.001;

/**
 * The formula, behind quick tests that settle the colors well outside the range (`none`) or well inside it (`whole`). It
 * would give those exactly the same weights.
 */
function quickly(q: Qualifier, fade: number, formula: string, none: string, whole: string) {
  const tests: { setup?: string; possible: string; sure: string }[] = [];
  /** Tests of a `value` against its limits. The formula is left a range that is soft all the way in. */
  const between = (value: string, limit: (share: number, near: 1 | -1) => string, [lo, hi]: number[]) => {
    const within = (soft: number, near: 1 | -1) => {
      const above = `gt(${value},${limit(lo! + soft, near)})`, below = `lte(${value},${limit(hi! - soft, near === 1 ? -1 : 1)})`;
      return lo === 0 ? below : hi === 1 ? above : `if(${above},${below})`;
    };
    return { possible: within(0, -1), sure: fade < 1 ? within((hi! - lo!) / 2 * fade, 1) : "0" };
  };
  if (limited(q.luma)) tests.push({ setup: `st(3,${Y})`, ...between("ld(3)", (share, near) => `${share * 65535 + near * NEAR}`, q.luma!) });
  if (q.hue !== undefined) {
    const hue = q.hue, width = q.width!;
    /**
     * Whether a hue is up to half a turn after `degrees` (1) or before it (-1), without working the hue out: at that
     * angle the middle channel is a fixed share of the way from the darkest to the brightest.
     */
    const beside = (degrees: number, way: 1 | -1, near: number) => {
      const turn = (degrees + 360) % 360 / 60, sixth = Math.floor(turn), rises = sixth % 2 === 0;
      const [top, middle, bottom] = [[0, 1, 2], [1, 0, 2], [1, 2, 0], [2, 1, 0], [2, 0, 1], [0, 2, 1]][sixth]!.map(i => `ld(${i})`);
      const share = rises ? turn - sixth : 1 - (turn - sixth), above = rises === way > 0;
      const line = share === 0 ? bottom : share === 1 ? top : `${bottom}+${share}*(${top}-${bottom})`;
      return `${above ? "gt" : "lt"}(${middle},${line}${near ? (above ? near : -near) < 0 ? `-${NEAR}` : `+${NEAR}` : ""})`;
    };
    const within = (reach: number, near: number) => reach >= 180 ? "1"
      : `if(${beside(hue - reach, 1, near)},${reach <= 90 ? "" : "1,"}${beside(hue + reach, -1, near)})`;
    // Every gray is on the line itself, where a soft edge has no weight yet. One of under a degree is left to the formula.
    const full = width * (1 - fade), soft = fade * width >= 1;
    // The formula is left a selection of nearly every hue, which has no grays, and one that is soft all the way in.
    tests.push({ possible: within(width, soft ? 0 : -NEAR), sure: full > 0 && full < 180 ? within(full, NEAR) : "0" });
  }
  if (limited(q.saturation)) tests.push({
    setup: `st(5,max(${R},max(${G},${B})));st(4,ld(5)-min(${R},min(${G},${B})))`,
    // Black counts as no saturation, which these tell too: nothing is above a share of 0, and 0 is not below it.
    ...between("ld(4)", (share, near) => `${share + near * 1e-7}*ld(5)`, q.saturation!),
  });
  const sure = tests.map(test => test.sure);
  const rest = sure.includes("0") ? `(${formula})` : sure.length ? `if(${sure.reduce((a, b) => `if(${a},${b})`)},${whole},(${formula}))` : whole;
  return tests.reduceRight((next, { setup, possible }) => `(${setup ? `${setup};` : ""}${possible === "1" ? next : `if(${possible},${next},${none})`})`, rest);
}

/** Whether the limits leave anything out. */
const limited = (limits: number[] | undefined) => !!limits && !(limits[0] === 0 && limits[1] === 1);

/**
 * A 16-bit gray plane of how much of the correction each pixel gets. The formula takes far longer than the rest of a
 * grade, so quick tests first settle the pixels well outside the range or well inside it, which get the same weights
 * the formula gives them.
 */
export function qualifierPlane(q: Qualifier, mix: number) {
  const fade = q.softness ?? .2;
  const range = (value: string, limits: number[]) => {
    const lo = limits[0]!, hi = limits[1]!;
    if (lo === 0 && hi === 1) return "1";
    const normalized = `(2*${value}-${lo}-${hi})/${hi-lo}`;
    return edge(lo === 0 ? normalized : hi === 1 ? `-(${normalized})` : `abs(${normalized})`, fade);
  };
  const setup = [...[0, 1, 2].map(i => `st(${i},ld(${i})/65535)`),
    ...(q.hue !== undefined || q.saturation ? [chroma] : []), ...(q.hue !== undefined ? [hue] : [])];
  const factors = [
    ...(q.hue !== undefined ? [hueWeight(q.hue, q.width!, fade)] : []),
    ...(q.saturation ? [range(S, q.saturation)] : []),
    ...(q.luma ? [range(Y, q.luma)] : []),
  ].join("*");
  const weight = (selected: string) => `${65535 * mix}*(${q.invert ? "1-" : ""}${selected})`;
  // geq computes only the red plane, then extractplanes gives a 16-bit grayscale weight.
  const expr = `st(0,r(X,Y));st(1,g(X,Y));st(2,b(X,Y));${quickly(q, fade, [...setup, weight(factors)].join(";"), weight("0"), weight("1"))}`;
  // A picture with transparency keeps it here: FFmpeg 9 loses half of some rows when it only drops that. One without
  // still takes the layout without.
  return `scale=iw:ih,format=gbrp16le|gbrap16le,geq=r='${expr}':g=0:b=0:a=0:i=nearest,extractplanes=r`;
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
