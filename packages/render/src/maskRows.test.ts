import { expect, it } from "vitest";
import { Transform } from "@scarlet/timeline";
import { fnum, resolveFfmpeg, runCapture } from "./exec.js";
import { animatedCropFilter, holdsPose, maskFilter, resolveTransform, type AnimatedMask } from "./graphTransform.js";

/** Coverage at sixteen bits, so a difference far below one level of an ordinary picture shows. */
async function coverage(filter: string, size = "160x96") {
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `color=white:s=${size}:r=10:d=0.4`,
    "-vf", `format=yuva444p16le,${filter},extractplanes=a`, "-f", "rawvideo", "-pix_fmt", "gray16le", "-"]);
  return stdout;
}
const plain = (cov: string) => `geq=lum='p(X,Y)':a='alpha(X,Y)*(${cov})':i=nearest`;
const moving = (from: number, to: number) => `(${from}+${to - from}*T/0.4)`;
const n = (v: string | number, lo?: number, hi?: number) => typeof v === "number"
  ? fnum(lo === undefined ? v : Math.min(hi!, Math.max(lo, v))) : lo === undefined ? `(${v})` : `clip(${v},${fnum(lo)},${fnum(hi!)})`;

/** The formulas as they were worked out whole for every pixel. */
function whole(mask: AnimatedMask) {
  const wrap = (cov: string) => mask.invert ? `(1-(${cov}))` : cov;
  const feather = n(mask.feather, 0, 0.5);
  if (mask.shape === "linear") return `st(0,0.5*W*1+0.5*H*0);st(1,max(1,(${feather})*2*ld(0)));st(2,(${n(mask.progress, 0, 1)})*(2*ld(0)+ld(1))-ld(0)-0.5*ld(1));` +
    wrap("clip((ld(2)-((X+0.5-0.5*W)*1+(Y+0.5-0.5*H)*0))/ld(1)+0.5,0,1)");
  if (mask.shape === "circle") return `st(0,0.5*hypot(W,H));st(1,max(1,(${feather})*ld(0)));st(2,${n(mask.radius, 0, 2)});st(3,ld(2)*(ld(0)+ld(1))-0.5*ld(1));` +
    wrap(`if(lte(ld(2),0),0,clip((ld(3)-hypot(X+0.5-W*(${n(mask.centerX)}),Y+0.5-H*(${n(mask.centerY)})))/ld(1)+0.5,0,1))`);
  return `st(0,0.5*W*(${n(mask.width, 0, 2)}));st(1,0.5*H*(${n(mask.height, 0, 2)}));st(2,min(ld(0),ld(1))*2*(${n(mask.cornerRadius, 0, 0.5)}));` +
    `st(3,abs(X+0.5-W*(${n(mask.x)}))-(ld(0)-ld(2)));st(4,abs(Y+0.5-H*(${n(mask.y)}))-(ld(1)-ld(2)));` +
    `st(5,hypot(max(ld(3),0),max(ld(4),0))+min(max(ld(3),ld(4)),0)-ld(2));st(6,max(1,(${feather})*min(W,H)));` +
    wrap("if(lte(min(ld(0),ld(1)),0),0,clip(-ld(5)/ld(6)+0.5,0,1))");
}

const base: AnimatedMask = { shape: "rect", invert: false, animated: true, progress: 1, angle: 0, centerX: 0.5, centerY: 0.5, radius: 0.5,
  x: 0.5, y: 0.5, width: 0.6, height: 0.5, cornerRadius: 0, feather: 0 };

it.each<Partial<AnimatedMask>>([
  {},
  { cornerRadius: 0.5 },
  { cornerRadius: 0.2, feather: 0.1, invert: true },
  { x: moving(0.2, 0.9), y: moving(0.4, 0.7), width: moving(0.3, 1.2), height: moving(0.8, 0.4), cornerRadius: moving(0, 0.5), feather: moving(0, 0.3) },
  { width: moving(0, 0.5), cornerRadius: 0.3, invert: true },
  { x: -0.2, y: 1.1, width: 1.5, height: 1.4, feather: 0.5, cornerRadius: 0.5 },
  { width: 0.01, height: 0.9, feather: 0.05 },
  { shape: "circle", centerX: moving(0.3, 0.6), centerY: moving(0.5, 0.4), radius: moving(0, 0.8), feather: 0.1 },
  { shape: "linear", progress: moving(0.1, 0.9), feather: 0.2, invert: true },
])("draws the same mask with its row worked out once: %o", async more => {
  const mask = { ...base, ...more };
  const [now, before] = await Promise.all([coverage(maskFilter(mask)), coverage(plain(whole(mask)))]);
  expect(now.length).toBe(160 * 96 * 2 * 4);
  expect(now.equals(before)).toBe(true);
});

it.each([0, 0.2])("draws the same moving crop with its row worked out once (corners %d)", async cornerRadius => {
  const tf = { ...resolveTransform({ id: "c", transform: Transform.parse({ cornerRadius, cropTop: 0.1 }) }),
    cropLeft: moving(0, 0.3), cropRight: moving(0.9, 0.1), cropBottom: moving(0.2, 0) };
  const setup = `st(0,W*(clip(${tf.cropLeft},0,1)));st(1,W*(1-(clip(${tf.cropRight},0,1))));st(2,H*(0.1));st(3,H*(1-(clip(${tf.cropBottom},0,1))))`;
  const cov = cornerRadius
    ? `${setup};st(4,min(X+0.5-ld(0),ld(1)-(X+0.5)));st(5,min(Y+0.5-ld(2),ld(3)-(Y+0.5)));st(6,min(max(0,ld(1)-ld(0)),max(0,ld(3)-ld(2)))*0.2);` +
      "if(gt(ld(1),ld(0))*gt(ld(3),ld(2)),if(lt(ld(4),ld(6))*lt(ld(5),ld(6)),clip(ld(6)+0.5-hypot(ld(6)-ld(4),ld(6)-ld(5)),0,1),clip(ld(4),0,1)*clip(ld(5),0,1)),0)"
    : `${setup};if(gt(ld(1),ld(0))*gt(ld(3),ld(2)),clip(X+0.5-ld(0),0,1)*clip(ld(1)-(X+0.5),0,1)*clip(Y+0.5-ld(2),0,1)*clip(ld(3)-(Y+0.5),0,1),0)`;
  const [now, before] = await Promise.all([coverage(animatedCropFilter(tf)), coverage(plain(cov))]);
  expect(now.equals(before)).toBe(true);
});

it("knows where a keyframed pose holds still", () => {
  const tf = resolveTransform({ id: "c", keyframes: [
    { time: 1, transform: { x: 0 }, ease: "linear" }, { time: 2, transform: { x: 0.2 }, ease: "linear" },
    { time: 5, transform: { x: 0.2 }, ease: "hold" }, { time: 8, transform: { x: 0 }, ease: "linear" },
  ] });
  expect([[0, 0.9], [2.1, 7.9], [8.1, 20]].map(([a, b]) => holdsPose(tf, a!, b!))).toEqual([true, true, true]);
  expect([[0, 1.5], [1.2, 1.4], [7, 9], [0, 20]].map(([a, b]) => holdsPose(tf, a!, b!))).toEqual([false, false, false, false]);
  expect(holdsPose(resolveTransform({ id: "still" }), 0, 5)).toBe(false);
});
