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
  return `scale=iw:ih,format=gbrp16le,geq=r='${expr}':g=0:b=0:i=nearest,extractplanes=r`;
}

/** Whether the limits leave anything out. */
const limited = (limits: number[] | undefined) => !!limits && !(limits[0] === 0 && limits[1] === 1);

// `divide` rounds down. Halfway to the next step is nearest on average, and both ends are exact.
const RATIO = "((val+0.5*(gt(val,0)*lt(val,65535)))/65535)";

/**
 * The most the steps of `qualifierSteps` can move a weight from the formula's, in 65535ths. A hue is measured to within
 * 30/65535 of a degree, a saturation to within 0.5/65535 and a luma to within 1.5/65535. A soft edge climbs at most 1.5
 * times as fast as a straight one.
 */
function furthestOff(q: Qualifier) {
  const fade = q.softness ?? .2;
  const span = (limits: number[]) => (limits[1]! - limits[0]!) / 2;
  return 1.5 / fade * ((q.hue === undefined ? 0 : 30 / q.width!)
    + (limited(q.saturation) ? 0.5 / span(q.saturation!) : 0) + (limited(q.luma) ? 1.5 / span(q.luma!) : 0));
}

// Half a level of the weight's 255 in an eight-bit picture. The picture itself then stays within one level.
const CLOSE_ENOUGH = 128;

/** The six orders of the channels, brightest first, and the hue between the two pure colors either side of each. */
const SECTORS = [["r", "g", "b", "60*F"], ["g", "r", "b", "120-60*F"], ["g", "b", "r", "120+60*F"],
  ["b", "g", "r", "240-60*F"], ["b", "r", "g", "240+60*F"], ["r", "b", "g", "mod(360-60*F,360)"]] as const;

/** The selection from steps over whole planes and tables of one value, each of which FFmpeg does in a pass of its own. */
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
  /** `a / b` in 65535ths, `a` being the smaller. */
  const ratio = (a: string, b: string) => blend("divide", a, step("limiter=min=1:max=65535", b));
  // `lut` holds a gray plane to 65280, so what must reach 65535 is made in two halves.
  const finish = (weight: string, from: string) => {
    const whole = `trunc(${65535 * mix}*(${q.invert ? "1-" : ""}${weight}))`;
    lines.push(`${read(blend("addition", step(`lut=c0='trunc(${whole}/2)'`, from), step(`lut=c0='st(9,${whole});ld(9)-trunc(ld(9)/2)'`, from)))}format=gray16le`);
  };

  const [wantHue, wantSaturation, wantLuma] = [q.hue !== undefined, limited(q.saturation), limited(q.luma)];
  const measured: { from: string; weight: string }[] = [];
  const input = plane();
  if (wantLuma) measured.push({
    from: step("colorchannelmixer=rr=0.2126:rg=0.7152:rb=0.0722:gg=0:bb=0,extractplanes=r", input),
    weight: rangeWeight("(val/65535)", q.luma!, fade),
  });
  if (wantHue || wantSaturation) {
    const [r, g, b] = [plane(), plane(), plane()];
    lines.push(`${read(input)}extractplanes=r+g+b${r}${g}${b}`);
    const more = blend("lighten", r, g), less = blend("darken", r, g);
    const top = blend("lighten", more, b), bottom = blend("darken", less, b);
    const spread = blend("subtract", top, bottom);
    if (wantSaturation) measured.push({ from: ratio(spread, top), weight: rangeWeight(RATIO, q.saturation!, fade) });
    if (wantHue) {
      const middle = blend("lighten", less, blend("darken", more, b));
      const part = ratio(blend("subtract", middle, bottom), spread);
      const none = step("lut=c0=0", spread), channel = { r, g, b };
      let weights = none;
      for (const [i, [first, second, last, degrees]] of SECTORS.entries()) {
        // A sector spans 60 degrees. Leave out one that ends before the selection begins.
        const away = Math.abs((30 + 60 * i - q.hue! + 540) % 360 - 180);
        if (away >= 30 + q.width!) continue;
        const own = step(`lut=c0='st(5,${degrees.replace("F", RATIO)});round(65280*${edge(hueDistance(q.hue!, q.width!), fade)})'`, part);
        // threshold: its third input where the first is at most the second, else its fourth.
        const ordered = step("threshold", channel[last], channel[second], own, weights);
        weights = step("threshold", channel[second], channel[first], ordered, weights);
      }
      // A gray has no hue.
      measured.push({ from: step("threshold", spread, none, none, weights), weight: "(val/65280)" });
    }
  }
  if (measured.length === 1) finish(measured[0]!.weight, measured[0]!.from);
  else {
    // blend multiplies in 32 bits with a sign: 46340 squared is the most that fits.
    let full = 46340;
    const product = measured.map(m => step(`lut=c0='round(46340*${m.weight})'`, m.from)).reduce((a, b) => {
      full = Math.floor(full * 46340 / 65535);
      return blend("multiply", a, b);
    });
    finish(`min(1,val/${full})`, product);
  }
  const splits = [...uses].map(([name, n]) => `${name}${n > 1 ? `split=${n}` : "null"}${Array.from({ length: n }, (_, i) => `${name.slice(0, -1)}u${i}]`).join("")}`);
  const last = lines.pop()!;
  return [`scale=iw:ih,format=gbrp16le${input}`, ...splits, ...lines, last].join(";");
}

/** Whether `qualifierPlane` takes the whole-plane steps for this range. */
export function takesSteps(q: Qualifier) {
  return (q.hue !== undefined || limited(q.saturation) || limited(q.luma)) && furthestOff(q) <= CLOSE_ENOUGH;
}

/**
 * A 16-bit gray plane of how much of the correction each pixel gets. The formula works it out exactly but slowly, so
 * the whole-plane steps stand in wherever they can be shown to give the same picture to within a level. A hard edge or
 * a very narrow range, where the smallest difference in a color can select a pixel or not, keeps the formula.
 */
export function qualifierPlane(q: Qualifier, mix: number, tag: string) {
  return takesSteps(q) ? qualifierSteps(q, mix, tag) : qualifierFormula(q, mix);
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
