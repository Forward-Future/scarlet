import { availableParallelism, endianness } from "node:os";
import { describe, expect, it } from "vitest";
import { resolveFfmpeg, runCapture } from "./index.js";
import { applyJoinOverlays, applyLayerMotions, type TransitionMotion } from "./transitions.js";

/*
 * What each step of a transition stands for, as a formula that FFmpeg works out for every pixel of every plane. Drawn that
 * way, a second of 4K with a transition took from five to thirty times as long as one without. The steps that Scarlet
 * uses in its place have to give the same picture.
 */
const W = 960, H = 540, fps = 10, start = 0.2, end = 0.7;
const through = "clip((T-0.2)/0.5,0,1)", smooth = `(${through}*${through}*(3-2*${through}))`, bell = `sin(PI*${through})`, peak = `pow(${bell},2)`;
const during = "enable='gte(t,0.199)*lt(t,0.699)'", arriving = "enable='lt(t,0.699)'";
const alpha = (value: string) => `geq=lum='p(X,Y)':cb='p(X,Y)':cr='p(X,Y)':a='alpha(X,Y)*clip(${value},0,1)':i=nearest:${arriving}`;
const mixed = (blur: string, weight: string, when: string) => `split=2[a][b];[b]gblur=${blur}:steps=2:${when}[c];[a][c]blend=all_expr='A*(1-${weight})+B*${weight}':${when}`;
const front = `(${smooth}*1.28-0.14)`, edge = (coordinate: string) => `(${front}-${coordinate})/0.07+0.5`;
const mirrored = (side: "X" | "Y", size: "W" | "H") => {
  const from = `((${side}-${size}/2)/(1-0.30*pow(${through},2.0))+${size}/2)`;
  return `clip(if(lt(${from},0),-${from},if(gte(${from},${size}),2*${size}-2-${from},${from})),0,${size}-1)`;
};
const smaller = (plane: string) => `${plane}(${mirrored("X", "W")},${mirrored("Y", "H")})`;

const steps: [string, Partial<TransitionMotion>, string][] = [
  ["dissolve", { type: "dissolve", role: "in" }, alpha(smooth)],
  ["slide", { type: "slide", role: "out" }, `geq=lum='p(X,Y)*(1-0.18*${smooth})':cb='p(X,Y)':cr='p(X,Y)':a='alpha(X,Y)':i=nearest:${during}`],
  ["whip to the side", { type: "whip", role: "out" }, mixed("sigma=37:sigmaV=0.5", peak, during)],
  ["whip up", { type: "whip", role: "in", direction: "up" }, mixed("sigma=0.5:sigmaV=21", peak, arriving)],
  ["blur", { type: "blur", role: "in" }, `${mixed("sigma=19:sigmaV=19", bell, arriving)},${alpha(smooth)}`],
  ["zoom out", { type: "zoom", role: "out", direction: "out" },
    `geq=lum='${smaller("p")}':cb='${smaller("p")}':cr='${smaller("p")}':a='${smaller("alpha")}':${during},${mixed("sigma=15:sigmaV=15", peak, during)}`],
  ["wipe to the left", { type: "wipe", role: "in" }, alpha(edge("((1-X/W)+0.14*(Y/H-0.5))"))],
  ["wipe down", { type: "wipe", role: "in", direction: "down" }, alpha(edge("((Y/H)+0.14*(X/W-0.5))"))],
];
const motion = (m: Partial<TransitionMotion>): TransitionMotion => ({ start, end, type: "dissolve", role: "in", direction: "left", color: "#000000", ...m });

const maxParallel = Math.max(2, Math.min(4, availableParallelism()));
const littleEndian = endianness() === "LE";
let running = 0;
const waiting: Array<() => void> = [];
async function withSlot<T>(task: () => Promise<T>): Promise<T> {
  if (running >= maxParallel) await new Promise<void>(resolve => { waiting.push(resolve); });
  running++;
  try {
    return await task();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

/** The pictures of a recipe that takes `[in]` and leaves its result in `[out]`. Ten-bit samples stay scaled by 4 to avoid copying into a JS array. */
function pictures(source: string, recipe: string, format: string) {
  return withSlot(async () => {
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-filter_complex", `${source}[in];${recipe}`, "-map", "[out]", "-fps_mode", "passthrough",
      "-pix_fmt", format, "-f", "rawvideo", "-"]);
    if (!format.endsWith("10le")) return stdout;
    const count = stdout.byteLength / 2;
    if (littleEndian) return stdout.byteOffset % 2 === 0 ? new Uint16Array(stdout.buffer, stdout.byteOffset, count) : new Uint16Array(Uint8Array.from(stdout).buffer);
    return Uint16Array.from({ length: count }, (_, i) => stdout.readUInt16LE(2 * i));
  });
}
/** How far two of them are apart on average, in 256ths of the way from black to white, and how much of them is more than four away. */
function apart(a: ArrayLike<number>, b: ArrayLike<number>, divisor = 1) {
  expect(b.length).toBe(a.length);
  let sum = 0, far = 0;
  const limit = 4 * divisor;
  for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i]! - b[i]!); sum += d; if (d > limit) far++; }
  return { average: sum / (a.length * divisor), far: far / a.length };
}
let label = 0;
const names = (prefix: string) => `[${prefix}${label++}]`;
/** Shapes with colours, brightness and soft edges, clear on the left and half clear on the right: what is see-through has to stay so. */
const source = (format: string, top: number) => {
  const unit = (top + 1) / 256, at = (value: string) => `'${unit}*(${value})'`;
  return `nullsrc=s=${W}x${H}:r=${fps}:d=0.1,format=${format},geq=lum=${at("120+60*sin(X/37)*cos(Y/29)+25*gt(mod(X+Y,90),45)")}:cb=${at("128+50*sin(X/23+Y/40)")}:cr=${at("128+50*cos(Y/19)")}` +
    `:a='${top}*clip((X-40)/40,0,1)*(1-0.5*clip((X-780)/40,0,1))':i=nearest,loop=loop=8:size=1,setpts=N`;
};

describe("the steps of a transition", () => {
  for (const deep of [false, true]) {
    const format = deep ? "yuva420p10le" : "yuva420p", full = deep ? "yuva444p10le" : "yuva444p", layer = source(format, deep ? 1023 : 255), divisor = deep ? 4 : 1;
    it.each(steps)(`draw a ${deep ? "ten-bit " : ""}%s as its formula does`, async (name, change, formula) => {
      const variants = ([{ width: W, height: H }, undefined] as const).map(size => {
        const lines: string[] = [], last = applyLayerMotions("[in]", [motion(change)], W, H, c => c, names, lines, undefined, deep, size);
        return { size, lines, last, recipe: lines.join(";") };
      });
      const [expected, ...actuals] = await Promise.all([
        pictures(layer, `[in]format=${full},${formula},format=${format}[out]`, format),
        ...variants.map(({ recipe, last }) => pictures(layer, `${recipe};${last}format=${format}[out]`, format)),
      ]);
      for (const [i, { size, lines, recipe }] of variants.entries()) {
        const { average, far } = apart(expected!, actuals[i]!, divisor);
        expect(average, size ? "in its own size" : "in any size").toBeLessThan(0.9);
        expect(far).toBeLessThan(0.01);
        // Nothing but a few pixels goes through a formula, and what is blurred much is smaller. Only for zooming out a layer needs a certain size for that.
        expect(recipe).not.toContain("all_expr");
        for (const line of lines) {
          if (line.includes("geq=") && (size || !line.includes("alpha("))) expect(line).toMatch(size ? /\]crop=w=(?:16|480):/ : /\]setsar=1,scale=w='(?:16|max\(16,ceil\(iw\/2\)\))':/);
          if (line.includes("gblur=") && name !== "zoom out") expect(line).toMatch(/\](?:setsar=1,)?scale=/);
        }
      }
    }, 180_000);

    it.each(["light", "burn"] as const)(`draw a ${deep ? "ten-bit " : ""}%s as its formula does`, async type => {
      const plain = deep ? "yuv420p10le" : "yuv420p", canvas = `${layer},format=${plain},setparams=colorspace=bt709:range=tv`, level = (value: number) => deep ? value * 1023 / 255 : value;
      const across = `(0.18+0.64*${smooth})`, away = `(pow(X/W-${across},2)+pow(Y/H-0.44,2))`, wave = `(X/W+0.22*(Y/H-0.5)-(-0.15+1.30*${smooth}))`;
      const core = `exp(-26*pow(${wave},2))`, halo = `exp(-7*pow(${wave},2))`, clip = (value: string) => `'clip(${value},0,${level(255)})'`;
      const [r, g, b] = type === "light" ? [`${level(255)}*${bell}*exp(-3.6*${away})`, `${level(204)}*${bell}*exp(-4.6*${away})`, `${level(118)}*${bell}*exp(-6.8*${away})`]
        : [[.92, .35], [.42, .58], [.10, .42]].map(([wide, narrow]) => `${level(255)}*${bell}*(${wide}*${halo}+${narrow}*${core})`);
      const back = deep ? "scale=out_color_matrix=bt2020:out_range=tv" : "scale=out_color_matrix=bt709:out_range=tv", when = "enable='gte(t,0.199)*lt(t,0.699)'";
      const lines: string[] = [], last = applyJoinOverlays("[in]", [motion({ type })], W, H, names, lines, undefined, deep);
      const [expected, actual] = await Promise.all([
        pictures(canvas, `[in]format=${deep ? "gbrp10le" : "gbrp"},split=2[a][b];[b]geq=r=${clip(r!)}:g=${clip(g!)}:b=${clip(b!)}:${when}[c];[a][c]blend=all_mode=screen:${when},${back},format=${plain}[out]`, plain),
        pictures(canvas, `${lines.join(";")};${last}format=${plain}[out]`, plain),
      ]);
      const { average, far } = apart(expected, actual, divisor);
      expect(average).toBeLessThan(0.5);
      expect(far).toBeLessThan(0.001);
    }, 180_000);
  }

  it("leave no line where a picture that zooms out meets its mirror image", async () => {
    // Colours at half size can only be placed at every other pixel, and half of all sizes can't be divided by four.
    const sizes = [[426, 240], [854, 480], [270, 480], [216, 270], [640, 360]] as const;
    const cases = sizes.flatMap(([width, height]) => ([false, true] as const).map(deep => {
      const lines: string[] = [], last = applyLayerMotions("[in]", [motion({ type: "zoom", role: "out", direction: "out" })], width, height, c => c, names, lines, undefined, deep, { width, height });
      return { width, height, deep, lines, last };
    }));
    const solids = await Promise.all(cases.map(({ width, height, deep, lines, last }) =>
      pictures(`color=white:s=${width}x${height}:r=${fps}:d=0.9,format=${deep ? "yuva420p10le" : "yuva420p"}`, `${lines.join(";")};${last}extractplanes=y[out]`, deep ? "gray10le" : "gray")));
    for (const [i, { width, height, deep }] of cases.entries()) {
      const solid = solids[i]!;
      let least = Infinity;
      for (let j = 0; j < solid.length; j++) if (solid[j]! < least) least = solid[j]!;
      expect(least / (deep ? 4 : 1), `${width}x${height}`).toBeGreaterThan(233);
    }
  }, 60_000);

  it("give an opaque picture the very values of the formula, on any clock", async () => {
    // A phone's clock, whole milliseconds, one that counts frames, a millionth, and ten million ticks a second.
    const clocks = ["1/600", "1/1000", "1001/30000", "1/1000000", "1/10000000"];
    const pairs = await Promise.all(clocks.map(clock => {
      const layer = `color=white:s=64x64:r=30000/1001:d=1,format=yuva420p,settb=${clock}`, lines: string[] = [];
      const last = applyLayerMotions("[in]", [motion({})], W, H, c => c, names, lines);
      return Promise.all([
        pictures(layer, `${lines.join(";")};${last}alphaextract[out]`, "gray"),
        pictures(layer, `[in]format=yuva444p,${alpha(smooth)},alphaextract[out]`, "gray"),
      ]);
    }));
    for (const [actual, expected] of pairs) expect(actual).toEqual(expected);
  }, 60_000);
});
