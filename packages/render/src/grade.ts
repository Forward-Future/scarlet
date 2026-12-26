import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Grade, gradeMaskBox, gradePixel, type GradeMask, type SpeedRampSlice } from "@scarlet/timeline";
import { fnum } from "./exec.js";
import { fineHueFilter, qualifierPlane } from "./gradeSelection.js";
import { escapeFilterPath } from "./filterPath.js";
import type { EffectContext } from "./effects.js";

/** The filter sees clip-local timestamps. Tracking is in the original camera's seconds. */
export interface GradeClock {
  localStart: number;
  sourceStart: number;
  speed: number;
  ramp?: readonly SpeedRampSlice[];
}

// Each graph owns its files. Cache only a bounded number of compiled tables for repeated cuts/previews.
const tables = new Map<string, string>();
let standalone: string | undefined;
function standaloneDirectory() {
  if (!standalone) {
    const dir = mkdtempSync(join(tmpdir(), "scarlet-grade-"));
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
    standalone = dir;
  }
  return standalone;
}

function compileLut(pixel: (rgb: number[]) => readonly number[]): string {
  const size = 33;
  const lines = [`LUT_3D_SIZE ${size}`];
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    const rgb = pixel([r / (size - 1), g / (size - 1), b / (size - 1)]);
    lines.push(rgb.map(x => x.toFixed(6)).join(" "));
  }
  return lines.join("\n") + "\n";
}

/** The `.cube` file of what `pixel` makes of every colour, named by the values it works with. */
export function cubeFile(name: string, values: unknown, pixel: (rgb: number[]) => readonly number[], ctx: EffectContext) {
  const key = createHash("sha256").update(JSON.stringify([name, values])).digest("hex");
  const file = join(ctx.tempDir ?? standaloneDirectory(), `${name}-${key}.cube`);
  if (existsSync(file)) return file;
  let text = tables.get(key);
  if (text === undefined) {
    text = compileLut(pixel);
    if (tables.size >= 8) tables.delete(tables.keys().next().value!);
    tables.set(key, text);
  }
  writeFileSync(file, text);
  return file;
}

// Keep expression depth logarithmic for long tracks: FFmpeg refuses one nested about a hundred levels deep. The four
// edges and playback clock are evaluated once per row, independent of the picture width. Values are validated numbers,
// never filter fragments.
export function segments(count: number, end: (i: number) => number, value: (i: number) => string, time: string, digits = 9) {
  const tree = (lo: number, hi: number): string => {
    if (lo === hi) return value(lo);
    const mid = (lo + hi) >> 1;
    return `if(lt(${time},${fnum(end(mid), digits)}),${tree(lo, mid)},${tree(mid + 1, hi)})`;
  };
  return tree(0, count - 1);
}

function sourceTime(clock: GradeClock | undefined) {
  if (!clock) return "T";
  const { sourceStart, localStart, speed, ramp } = clock;
  const dt = `(T-${fnum(localStart, 9)})`;
  if (!ramp?.length) return `(${fnum(sourceStart, 9)}+${fnum(speed, 9)}*${dt})`;
  const delta = segments(ramp.length, i => ramp[i]!.outEnd, i => {
    const s = ramp[i]!;
    return `(${fnum(s.srcStart, 9)}+(${dt}-${fnum(s.outStart, 9)})*${fnum(s.speed, 9)})`;
  }, dt);
  return `(${fnum(sourceStart, 9)}${speed < 0 ? "-" : "+"}${delta})`;
}

function spatialMask(mask: GradeMask, clock: GradeClock | undefined, yuv: boolean, qualified: boolean) {
  const keys = mask.keyframes;
  const moving = !!keys && clock?.speed !== 0 && keys.some(key => key.box.some((v, i) => v !== keys[0]!.box[i]));
  const edge = (k: number) => {
    if (!moving) return fnum(gradeMaskBox(mask, clock?.sourceStart ?? 0)[k]!, 9);
    return segments(keys.length - 1, i => keys[i + 1]!.time, i => {
      const a = keys[i]!, b = keys[i + 1]!;
      const x = a.box[k]!, dx = b.box[k]! - x;
      return dx === 0 ? fnum(x, 9) :
        `(${fnum(x, 9)}+${fnum(dx, 9)}*clip((ld(0)-${fnum(a.time, 9)})/${fnum(b.time-a.time, 9)},0,1))`;
    }, "ld(0)");
  };
  // Everything that is the same along a row is worked out at its first sample. Three stretches of a row have a known
  // weight: left and right of the mask (0) and its unfeathered middle (1). Only the feather between them needs the
  // distance worked out for each sample. The stretches stop a hundredth of a sample and a millionth of the mask's size
  // short of where they could. Rounding is over a hundred thousand times smaller, even in a 16K picture, so the full sum
  // still decides every sample at an edge, and the weights are those of the full sum everywhere.
  const feather = mask.feather ?? 0.2;
  const rect = mask.shape === "rect";
  /** Half the width, in samples, of the row's part of the mask within `radius` of its middle. Below 0, so empty, where there is none. */
  const reach = (radius: number, slack: string) => {
    const r = fnum(radius, 12);
    const across = rect ? r : `sqrt(${r}*${r}-ld(2)*ld(2))`;
    return `if(lt(abs(ld(2)),${r}),W*ld(4)/2*${across}${slack},-1)`;
  };
  const setup = [
    `st(0,${sourceTime(clock)})`, ...[0,1,2,3].map(i => `st(${i + 1},${edge(i)})`),
    "st(2,(2*(Y+0.5)/H-ld(2)-ld(4))/(ld(4)-ld(2)))", "st(4,ld(3)-ld(1))", "st(0,W*(ld(1)+ld(3))/2-0.5)",
    // Both edges are in the full sum's part, also on a row that only touches one.
    `st(5,${reach(1.000001, "+0.01")})`, "st(7,ld(0)-ld(5))", "st(9,ld(0)+ld(5))",
    `st(5,${reach(1 - feather - 0.000001, "-0.01")})`, "st(8,ld(0)+ld(5))", "st(0,ld(0)-ld(5))",
  ].join(";");
  const x = "((2*(X+0.5)/W-ld(1)-ld(3))/ld(4))";
  const radius = rect ? `max(abs(${x}),abs(ld(2)))` : `hypot(${x},ld(2))`;
  const weight = feather ? `st(5,clip((1-${radius})/${fnum(feather, 12)},0,1));ld(5)*ld(5)*(3-2*ld(5))` : `lte(${radius},1)`;
  // Fill each YUV plane to its full numeric range, then evaluate at that plane's sample centers.
  // p(0,0) gives 255, 1023, etc. for its negotiated depth. Legal white is too low for full coverage.
  const trim = moving || qualified ? "" : "trim=end_frame=1,";
  const level = qualified ? "p(X,Y)" : yuv ? "ld(6)" : "65535";
  const [outside, inside] = mask.invert ? [level, "0"] : ["0", level];
  const expr = `ifnot(X,${setup}${yuv && !qualified ? ";st(6,p(0,0))" : ""});` +
    `if(gt(X,ld(9)),${outside},if(lt(X,ld(7)),${outside},if(gt(X,ld(0))*lt(X,ld(8)),${inside},` +
    `${level}*${mask.invert ? `(1-(${weight}))` : `(${weight})`})))`;
  if (qualified) return `geq=lum='${expr}':i=nearest`;
  return yuv ? `${trim}lutyuv=y=65535:u=65535:v=65535,geq=lum='${expr}':i=nearest`
    : `${trim}extractplanes=g,geq=lum='${expr}':i=nearest,format=gbrap16le`;
}

function coverage(mask: Grade["mask"], qualifier: Grade["qualifier"], clock: GradeClock | undefined, yuv: boolean, mix: number, tag: string, ctx: EffectContext) {
  if (!qualifier) return spatialMask(mask!, clock, yuv, false);
  return [
    qualifierPlane(qualifier, mix, tag, ctx.singlePixels, ctx.sourcePixels),
    ...(mask ? [spatialMask(mask, clock, yuv, true)] : []),
    // Replicate the weight into all planes, including chroma. RGB-to-YUV conversion here
    // would instead give the chroma planes a constant half-strength mask.
    yuv ? "mergeplanes=map0p=0:map1p=0:map2p=0:format=yuv444p16le,scale=iw:ih:flags=bilinear" : "format=gbrap16le",
  ].join(",");
}

/** Blend at the source's precision, leaving alpha intact. White over black previews the combined selection. */
export function gradeFilter(params: Record<string, unknown>, ctx: EffectContext): string | undefined {
  const { mask, qualifier, ...grade } = Grade.parse(params);
  if (!grade.matte && (grade.mix === 0 || !Object.keys(grade).length)) return;
  const fine = fineHueFilter(grade);
  const mix = fine ? grade.mix ?? 1 : 1;
  const key = qualifier ?? (mix < 1 ? { luma: [0, 1] } : undefined);
  const primary = fine ? { ...grade, hues: undefined, saturation: undefined, mix: undefined } : grade;
  const lut = `lut3d=file=${escapeFilterPath(cubeFile("grade", primary, rgb => gradePixel(primary, rgb), ctx))}:interp=tetrahedral`;
  const correction = fine ? `${lut},${fine}` : lut;
  if (!mask && !key) return `format=gbrap16le,${correction}`;
  const tag = ctx.nextLabel!("grade");
  // A round trip through RGB clips over-range YUV highlights even where the mask is black.
  // Split before conversion, then let maskedmerge negotiate the source format on all three inputs. A graphics chip
  // hands over a layout it can't take, and all three would become RGB, the weights too: name the recording's own.
  const yuv = !!ctx.sourceYuv && !grade.matte;
  const layout = typeof ctx.sourceYuv === "string" ? `format=${ctx.sourceYuv},` : "";
  return [
    `${yuv ? layout : "scale=iw:ih,format=gbrap16le,"}split=3[${tag}a][${tag}b][${tag}c]`,
    `[${tag}b]${yuv ? `scale=iw:ih,format=gbrp16le,${correction},scale=iw:ih` : correction}[${tag}graded]`,
    `[${tag}c]${coverage(mask, key, ctx.gradeClock, yuv, mix, tag, ctx)}[${tag}weight]`,
    ...(grade.matte ? [`[${tag}a]lutrgb=r=0:g=0:b=0[${tag}black]`] : []),
    `[${tag}${grade.matte ? "black" : "a"}][${tag}graded][${tag}weight]maskedmerge=planes=7`,
  ].join(";");
}
