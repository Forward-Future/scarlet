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

export function qualifierPlane(q: NonNullable<Grade["qualifier"]>, mix: number) {
  const fade = q.softness ?? .2;
  const range = (value: string, limits: number[]) => {
    const lo = limits[0]!, hi = limits[1]!;
    if (lo === 0 && hi === 1) return "1";
    const normalized = `(2*${value}-${lo}-${hi})/${hi-lo}`;
    return edge(lo === 0 ? normalized : hi === 1 ? `-(${normalized})` : `abs(${normalized})`, fade);
  };
  const setup = [rgb, ...(q.hue !== undefined || q.saturation ? [chroma] : []), ...(q.hue !== undefined ? [hue] : [])];
  const factors = [
    ...(q.hue !== undefined ? [hueWeight(q.hue, q.width!, fade)] : []),
    ...(q.saturation ? [range(S, q.saturation)] : []),
    ...(q.luma ? [range(Y, q.luma)] : []),
  ].join("*");
  // geq computes only the red plane, then extractplanes gives a 16-bit grayscale weight.
  const expr = [...setup, `${65535 * mix}*(${q.invert ? "1-" : ""}${factors})`].join(";");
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
