import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, emptyTimeline, gradeMaskWeight, gradePixel, gradeQualifierWeight, makeMediaClip, type Grade } from "@scarlet/timeline";
import { effectFilters, hasSdrGrade } from "./effects.js";
import { resolveFfmpeg, runCapture } from "./exec.js";
import { qualifierPlane } from "./gradeSelection.js";
import { buildFilterGraph } from "./graph.js";

const ff = async (...args: string[]) => (await runCapture(resolveFfmpeg(), ["-v", "error", "-y", ...args])).stdout;
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-grade-test-"));
  await ff("-f", "lavfi", "-i", "color=gray:s=160x96:r=10:d=4", "-pix_fmt", "yuv420p", "-c:v", "libx264", join(dir, "clip.mp4"));
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
const effect = (params: Grade) => ({ type: "grade", enabled: true, params });
const filters = (grade: Grade) => effectFilters([effect(grade)], "video", {
  mediaRoot: dir, tempDir: dir, warn: message => { throw new Error(message); },
}).join(",");
const samples = (deep: Buffer) => new Uint16Array(new Uint8Array(deep).buffer);
const sample = (buf: Buffer, x: number, y: number, i = 0) => {
  const start = 4 * ((i * 96 + y) * 160 + x);
  return [...buf.subarray(start, start + 4)];
};
async function render(grade: Grade, input = "color=gray@0.5:s=160x96:r=4:d=1,format=rgba") {
  return ff("-f", "lavfi", "-i", input, "-vf", filters(grade), "-f", "rawvideo", "-pix_fmt", "rgba", "-");
}

describe("editable grades in the renderer", () => {
  it("calibrates the midtone wheel on a 256-step ramp and preserves the ends", async () => {
    const ramp = await render({ midtones: [.1,0,-.1] }, "nullsrc=s=256x2:r=1:d=1,format=gbrp,geq=r=X:g=X:b=X");
    const tone = (x: number) => ramp[x*4]! - ramp[x*4+2]!;
    expect(tone(0)).toBe(0);
    expect(tone(64)).toBeCloseTo(26, -1);
    expect(tone(128)).toBeGreaterThanOrEqual(50);
    expect(tone(192)).toBeCloseTo(25, -1);
    expect(tone(255)).toBe(0);
    expect(hasSdrGrade([effect({ exposure: 1 })])).toBe(true);
  });

  it("keeps near-black detail in the compiled grade when shadow protection is requested", async () => {
    const source = "nullsrc=s=256x2:r=1:d=1,format=gbrp,geq=r=X:g=X:b=X";
    const correction = { contrast: 1.25, exposure: .4 };
    const grade = { ...correction, shadowRolloff: 1 };
    const hard = await render(correction, source);
    const protectedRamp = await render(grade, source);
    expect(hard[16 * 4]).toBeLessThan(2);
    expect(protectedRamp[16 * 4]).toBeGreaterThan(13);
    for (const signal of [0, 8, 16, 32, 64, 128, 192, 255]) {
      const input = signal / 255;
      const reference = gradePixel(grade, [input, input, input]);
      expect(Math.abs(protectedRamp[signal * 4]! - reference[0] * 255)).toBeLessThan(2);
    }
  });

  it("bakes the same transform used by the fitter without changing source alpha", async () => {
    const grade = {
      exposure: -.25, warmth: .05, tint: -.03, saturation: .86, contrast: 1.03,
      curves: { red: [[.3,.34]] }, hues: [{ hue: 30, width: 35, shift: 10 }], midtones: [.02,0,-.02],
    };
    const bytes = await render(grade, "color=0xc08040@0.5:s=160x96:r=1:d=1,format=rgba");
    const rgb = sample(bytes, 80, 48);
    const target = gradePixel(grade, [192/255,128/255,64/255]);
    target.forEach((v,i) => expect(Math.abs(rgb[i]! - 255*v)).toBeLessThan(2));
    expect(rgb[3]).toBe(127);
  });

  it("keeps the edges of a feathered inverted window and a color qualifier visible in a combined matte", async () => {
    const mask = { box: [.1,.1,.6,.9], feather: .4, invert: true };
    const grade = { mask, qualifier: { hue: 0, width: 25 }, matte: true };
    const buf = await render(grade, "color=red@0.5:s=160x96:r=4:d=1,format=rgba,drawbox=x=120:w=40:h=96:color=blue:t=fill");
    expect(buf.byteLength).toBe(4*160*96*4);
    for (const i of [0,3]) {
      for (const x of [0,19,26,30,50,100,145]) {
        const [r,g,b,a] = sample(buf,x,48,i);
        const expected = x > 120 ? 0 : 255 * gradeMaskWeight(mask, (x+.5)/160, 48.5/96, i/4);
        expect(Math.abs(r! - expected)).toBeLessThan(2);
        expect(g).toBe(r); expect(b).toBe(r); expect(a).toBe(127);
      }
    }
  });

  it("selects hues between LUT nodes, including a tenth-degree key, and intersects luma and saturation", async () => {
    const input = "color=0xf00400@0.5:s=160x96:r=1:d=1,format=rgba";
    const q = { hue: 1, width: .1, luma: [.1, .3], saturation: [.9,1] };
    const selected = sample(await render({ qualifier: q, matte: true }, input), 80, 48);
    expect(selected).toEqual([255,255,255,127]);
    const rejected = sample(await render({ qualifier: { ...q, hue: 1.2 }, matte: true }, input), 80, 48);
    expect(rejected).toEqual([0,0,0,127]);
    const adjusted = sample(await render({ qualifier: q, saturation: 0 }, input), 80, 48);
    expect(Math.abs(adjusted[0]! - adjusted[1]!)).toBeLessThan(2);
  });

  it("rotates a narrow hue band between LUT grid points and leaves the next hue alone", async () => {
    const grade = { hues: [{ hue: 1, width: .1, shift: 115, saturation: .95, luminance: .03 }], saturation: 1.1, mix: .75 };
    for (const g of [4, 8]) {
      const hex = g.toString(16).padStart(2, "0");
      const result = sample(await render(grade, `color=0xf0${hex}00@0.5:s=160x96:r=1:d=1,format=rgba`), 80, 48);
      const reference = gradePixel(grade, [240/255, g/255, 0]);
      reference.forEach((v,i) => expect(Math.abs(result[i]! - 255*v)).toBeLessThan(2));
      expect(result[3]).toBe(127);
    }
  });

  it.each<NonNullable<Grade["qualifier"]>>([
    ...[0, 30, 75, 120, 200, 285, 360].map(hue => ({ hue, width: 35 })),
    { hue: 30, width: 90 }, { hue: 210, width: 130 }, { hue: 100, width: 180 }, { hue: 30, width: 180, softness: 0 }, { hue: 45, width: 25, softness: 0 },
    { hue: 300, width: 60, softness: 1 }, { hue: 15, width: 40, invert: true }, { luma: [0, .4] }, { luma: [.6, 1] }, { luma: [.3, .7], invert: true },
    { luma: [0, 1] }, { saturation: [.3, 1] }, { saturation: [0, .3] }, { saturation: [.2, .8], softness: 0 },
    { hue: 30, width: 40, saturation: [.1, 1], luma: [.2, .9] }, { hue: 200, width: 100, saturation: [.2, .7], luma: [.1, .6], softness: .5, invert: true },
  ])("weighs every color by the formula, whichever quick test settles it (%j)", async qualifier => {
    // Colors all over, grays and near grays, black, and hues right at both ends of the range and of its soft edges.
    const { hue = 0, width = 30, softness = .2 } = qualifier, side = 128, colors: number[][] = [];
    let seed = 7;
    const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
    for (let i = 0; i < side * side; i++) {
      const top = random(), saturation = random(), edge = [1, 1 - softness][i >> 3 & 1]! + (random() - .5) * 1e-3;
      const at = i % 4 ? random() * 360 : (hue + (i & 4 ? 1 : -1) * width * edge + 720) % 360;
      const channel = (n: number) => { const k = (n + at / 60) % 6; return top - top * saturation * Math.max(0, Math.min(k, 4 - k, 1)); };
      colors.push((i % 16 === 1 ? [top, top, top] : i % 16 === 2 ? [0, 0, 0] : i % 16 === 3 ? [top, top + 2e-5, top] : [channel(5), channel(3), channel(1)])
        .map(value => Math.min(65535, Math.round(value * 65535))));
    }
    const picture = join(dir, "colors.raw");
    await writeFile(picture, Uint16Array.from([1, 2, 0].flatMap(c => colors.map(color => color[c]!))));
    const weights = samples(await ff("-f", "rawvideo", "-pix_fmt", "gbrp16le", "-s", `${side}x${side}`, "-i", picture,
      "-vf", qualifierPlane(qualifier, 1), "-f", "rawvideo", "-pix_fmt", "gray16le", "-"));
    expect(weights.length).toBe(colors.length);
    // FFmpeg drops the fraction, and the two work out a hue in a different order.
    const wrong = colors.filter((color, i) => Math.abs(weights[i]! - 65535 * gradeQualifierWeight(qualifier, color.map(value => value / 65535))) > 1.001);
    expect(wrong).toEqual([]);
  });

  it("prevents a local grade from changing the preceding grade or white balance outside its mask", async () => {
    const local = effect({ exposure: .5, mask: { shape: "rect", box: [.8,0,1,1], feather: 0 } });
    for (const first of [effect({ contrast: .9 }), { type: "whiteBalance", enabled: true, params: { warmth: .3 } }]) {
      const read = (stack: typeof first[]) => ff("-f", "lavfi", "-i", "testsrc2=s=160x96:r=1:d=1,format=yuv420p",
        "-vf", effectFilters(stack, "video", { mediaRoot: dir, tempDir: dir, sourceYuv: true, warn: () => {} }).join(","),
        "-f", "rawvideo", "-pix_fmt", "yuv420p", "-");
      const a = await read([first]), b = await read([first, local]);
      let peak = 0;
      for (let y = 0; y < 96; y++) for (let x = 0; x < 80; x++) {
        const n = y * 160 + x;
        peak = Math.max(peak, Math.abs(a[n]! - b[n]!));
      }
      expect(peak).toBeLessThanOrEqual(first.type === "grade" ? 0 : 1);
      expect(a.equals(b)).toBe(false);
    }
  });

  it("preserves out-of-range highlights and chroma byte for byte outside a local YUV grade", async () => {
    const grade: Grade = { midtones: [.2, 0, -.2], mask: { box: [.6, 0, 1, 1], shape: "rect", feather: 0 } };
    const local = (params: Grade) => effectFilters([effect(params)], "video", {
      mediaRoot: dir, tempDir: dir, sourceYuv: true, warn: () => {},
    }).join(",");
    const read = (filter: string) => ff("-f", "lavfi", "-i",
      "testsrc2=s=160x96:r=1:d=1,format=yuv422p10le,geq=lum='if(lt(X,W/2),1008,500)':cb='cb(X,Y)':cr='cr(X,Y)'",
      "-vf", filter, "-f", "rawvideo", "-pix_fmt", "yuv422p10le", "-");
    const before = await read("null");
    expect(before.readUInt16LE(0)).toBe(1008);
    for (const params of [grade, { ...grade, qualifier: { luma: [.1,.9] } }]) {
      const after = await read(local(params));
      expect(after.equals(before)).toBe(false);
      for (const [offset, width] of [[0,160],[160*96,80],[240*96,80]] as const) {
        for (let y = 0; y < 96; y++) {
          const start = 2 * (offset + y * width);
          expect(after.subarray(start, start + width).equals(before.subarray(start, start + width))).toBe(true);
        }
      }
    }
  });

  it.each([["nv12", "yuv420p"], ["p010le", "yuv420p10le"], ["p210le", "yuv422p10le"]])(
    "leaves what a range doesn't select alone when the graphics chip hands the picture over as %s", async (packed, stored) => {
      const bytes = stored.includes("10") ? 2 : 1;
      // Bright on the left, dark on the right.
      const read = (filter: string) => ff("-f", "lavfi", "-i", `testsrc2=s=160x96:r=1:d=1,format=${stored},` +
        `geq=lum='if(lt(X,W/2),max(lum(X,Y),${bytes === 2 ? 720 : 180}),lum(X,Y)/3)':cb='cb(X,Y)':cr='cr(X,Y)',format=${packed}`,
        // A clip is fitted to the frame after its grade, so what is written doesn't settle the grade's own layout.
        "-vf", filter + ",scale=iw:ih", "-f", "rawvideo", "-pix_fmt", stored, "-");
      const before = await read("null");
      const after = await read(effectFilters([effect({ exposure: .8, qualifier: { luma: [0, .3] } })], "video", {
        mediaRoot: dir, tempDir: dir, sourceYuv: stored, warn: () => {},
      }).join(","));
      expect(after.equals(before)).toBe(false);
      for (let y = 0; y < 96; y++) {
        const start = y * 160 * bytes, end = start + 72 * bytes;
        expect(after.subarray(start, end).equals(before.subarray(start, end)), `row ${y}`).toBe(true);
      }
    });

  // The mask's flat parts are filled in without the sum for each sample. Every sample must be what the sum gives.
  const moving = [{ time: 0, box: [0, .1, .3, .8] }, { time: 1, box: [.4, 0, 1, 1] }, { time: 2, box: [.9, .6, 1, .62] }];
  const wide = [{ time: 0, box: [.1234567, .1, .7, .9] }, { time: 1, box: [.3, 0, 1, 1] }, { time: 2, box: [.5, 0, .5002, 1] }];
  it.each([{ w: 97, h: 55, keys: moving }, { w: 7680, h: 9, keys: wide }].flatMap(size => (["ellipse", "rect"] as const).flatMap(shape =>
    [0, .02, .3, 1].flatMap(feather => [false, true].map(invert => ({ ...size, shape, feather, invert }))))))(
    "draws every sample of a moving mask as one sum does ($w wide, $shape, feather $feather, invert $invert)", async ({ w, h, keys, shape, feather, invert }) => {
      const edge = (k: number) => {
        const between = (a: number, b: number) => `(${keys[a]!.box[k]}+(${(keys[b]!.box[k]! - keys[a]!.box[k]!).toFixed(9)})*clip(ld(0)-${a},0,1))`;
        return `if(lt(ld(0),1),${between(0, 1)},${between(1, 2)})`;
      };
      const x = "((2*(X+0.5)/W-ld(1)-ld(3))/(ld(3)-ld(1)))", y = "((2*(Y+0.5)/H-ld(2)-ld(4))/(ld(4)-ld(2)))";
      const radius = shape === "rect" ? `max(abs(${x}),abs(${y}))` : `hypot(${x},${y})`;
      const weight = feather ? `st(5,clip((1-${radius})/${feather},0,1));ld(5)*ld(5)*(3-2*ld(5))` : `lte(${radius},1)`;
      const sum = `st(0,T);${[0, 1, 2, 3].map(k => `st(${k + 1},${edge(k)})`).join(";")};65535*${invert ? `(1-(${weight}))` : `(${weight})`}`;
      const draw = (filter: string) => ff("-f", "lavfi", "-i", `color=gray:s=${w}x${h}:r=4:d=2,format=gbrap16le`,
        "-vf", `${filter},extractplanes=g`, "-f", "rawvideo", "-pix_fmt", "gray16le", "-");
      const [drawn, summed] = await Promise.all([
        draw(filters({ mask: { shape, feather, invert, keyframes: keys }, matte: true })),
        draw(`extractplanes=g,geq=lum='${sum}':i=nearest,format=gbrap16le`),
      ]);
      expect(drawn.length).toBe(w * h * 2 * 8);
      expect(drawn.equals(summed)).toBe(true);
      const weights = new Uint16Array(new Uint8Array(drawn).buffer);
      let furthest = 0;
      for (let i = 0; i < 8; i++) for (let row = 0; row < h; row++) for (let column = 0; column < w; column++) {
        const wanted = 65535 * gradeMaskWeight({ shape, feather, invert, keyframes: keys }, (column + .5) / w, (row + .5) / h, i / 4);
        furthest = Math.max(furthest, Math.abs(weights[(i * h + row) * w + column]! - wanted));
      }
      expect(furthest).toBeLessThan(1.001);
    });

  it.skipIf(process.platform !== "darwin")("draws a grade limited to a range alike from the Mac's graphics chip and its processor", async () => {
    const file = "camera.mp4", bt709 = "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709";
    // From dark to light in one colour: a virtual Mac's decoder, as GitHub has, blurs colours where two of them meet.
    await ff("-f", "lavfi", "-i", "color=black:s=640x360:r=10:d=1,format=yuv420p,geq=lum='16+219*X/W':cb=100:cr=160," + bt709, "-c:v", "libx264", join(dir, file));
    const project = createProject("Color", { width: 640, height: 360, fps: 10 });
    project.media.push({ id: "m", kind: "video", name: "Camera", path: file, width: 640, height: 360, fps: 10, hasAlpha: false,
      originalPlaybackType: 'video/mp4; codecs="avc1.64001e"' });
    const timeline = emptyTimeline(project.id);
    timeline.tracks[0]!.clips = [makeMediaClip("m", 0, 1, 0, { effects: [effect({ exposure: .8, qualifier: { luma: [0, .3] } })] })];
    const read = async (decoder?: "videotoolbox") => {
      const graph = await buildFilterGraph(project, timeline, { start: 0, end: .5 }, { mediaRoot: dir, tempDir: dir, pictureOnly: true, decoder });
      try {
        expect(graph.args.includes("-hwaccel")).toBe(!!decoder);
        return await ff(...graph.args, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-");
      } finally { await graph.cleanup(); }
    };
    const processor = await read(), chip = await read("videotoolbox");
    let furthest = 0;
    processor.forEach((value, i) => { furthest = Math.max(furthest, Math.abs(value - chip[i]!)); });
    expect(furthest).toBeLessThanOrEqual(1);
  });

  it.each(["ellipse", "rect"] as const)("keeps the see-through parts of a graphic under a grade limited to an area (%s)", async shape => {
    const bt709 = "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709";
    await ff("-f", "lavfi", "-i", "color=0x2040c0:s=160x96:r=10:d=1,format=yuv420p," + bt709, "-c:v", "libx264", join(dir, "under.mp4"));
    // Drawn on its right half only, in the format of the graphics Scarlet makes.
    await ff("-f", "lavfi", "-i", "color=0xd07030:s=160x96:r=10:d=1,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='255*gt(X,80)'," +
      "scale=out_color_matrix=bt709:out_range=tv,format=yuva444p10le," + bt709, "-c:v", "prores_ks", "-profile:v", "4444", "-q:v", "1", join(dir, "card.mov"));
    const project = createProject("Color", { width: 160, height: 96, fps: 10 });
    project.media.push({ id: "under", kind: "video", name: "Under", path: "under.mp4", width: 160, height: 96, fps: 10, hasAlpha: false },
      { id: "card", kind: "graphic", name: "Card", path: "card.mov", width: 160, height: 96, fps: 10, hasAlpha: true });
    const read = async (effects: ReturnType<typeof effect>[]) => {
      const timeline = emptyTimeline(project.id);
      timeline.tracks[0]!.clips = [makeMediaClip("under", 0, 1, 0)];
      timeline.tracks.push({ ...timeline.tracks[0]!, id: "v2", clips: [makeMediaClip("card", 0, 1, 0, { effects })] });
      const graph = await buildFilterGraph(project, timeline, { start: 0, end: .2 }, { mediaRoot: dir, tempDir: dir, pictureOnly: true });
      try {
        const frame = await ff(...graph.args, "-frames:v", "1", "-pix_fmt", "rgba", "-f", "rawvideo", "-");
        return { empty: sample(frame, 40, 48), drawn: sample(frame, 120, 48) };
      } finally { await graph.cleanup(); }
    };
    const plain = await read([]), graded = await read([effect({ exposure: .4, mask: { shape, box: [.5, .1, .9, .9] } })]);
    expect(graded.empty).toEqual(plain.empty);
    expect(graded.drawn[1]!).toBeGreaterThan(plain.drawn[1]! + 10);
  });

  it("keeps a moving selective grade on the same source through trim, faster playback and frame previews", async () => {
    const project = createProject("Color", { width: 160, height: 96, fps: 10 });
    project.media.push({ id: "m", kind: "video", name: "Camera", path: "clip.mp4", width: 160, height: 96, fps: 10, hasAlpha: false });
    const timeline = emptyTimeline(project.id);
    const grade: Grade = { midtones: [.3,0,-.3], mask: { shape: "rect", feather: .05, keyframes: [
      { time: 1, box: [0,.1,.25,.9] }, { time: 2, box: [.375,.1,.625,.9] }, { time: 3, box: [.75,.1,1,.9] },
    ] } };
    const clip = makeMediaClip("m", 1, 3, .2, { speed: 2, effects: [effect(grade)] });
    timeline.tracks[0]!.clips = [clip];
    const frames = async (start: number, end: number, singleFrame = false) => {
      const graph = await buildFilterGraph(project, timeline, { start, end }, { mediaRoot: dir, pictureOnly: true, singleFrame });
      try {
        expect(graph.warnings).toEqual([]);
        return await ff(...graph.args, "-f", "rawvideo", "-pix_fmt", "rgba", "-");
      } finally { await graph.cleanup(); }
    };
    const movie = await frames(.2,1.2);
    expect(movie.byteLength).toBe(10*160*96*4);
    const preview = await frames(.7,.8,true);
    const section = await frames(.7,1.2);
    expect(section.equals(movie.subarray(5*160*96*4))).toBe(true);
    expect(preview.equals(section.subarray(0,160*96*4))).toBe(true);
    for (const [i,x] of [[0,20],[5,80],[9,128]] as const) {
      const [r,g,b] = sample(movie,x,48,i);
      expect(r! - b!).toBeGreaterThan(130);
      const [rr,gg,bb] = sample(movie, x === 20 ? 128 : 20,48,i);
      expect(Math.abs(rr! - bb!)).toBeLessThan(5);
      expect(Math.abs(g! - gg!)).toBeLessThan(5);
    }
    clip.reverse = true;
    const reverse = await frames(.2,1.2);
    // The source window ends at 3s, but its last displayed frame is 2.9s. The mask starts
    // six pixels to the left of its 3s position. Both a render and a preview use that frame.
    const reversePreview = await frames(.2, .3, true);
    for (const frame of [reverse, reversePreview]) {
      expect(sample(frame,116,48)[0]).toBeGreaterThan(180);
      expect(sample(frame,158,48)[0]).toBeLessThan(140);
    }
    expect(sample(reverse,135,48)[0]).toBeGreaterThan(180);
    expect(sample(reverse,20,48)[0]).toBeLessThan(140);
    clip.reverse = false;
    clip.freezeFrame = true;
    const freeze = await frames(.2,1.2);
    expect(sample(freeze,20,48,9)).toEqual(sample(freeze,20,48));
    expect(sample(freeze,20,48,9)[0]).toBeGreaterThan(180);
  });
});
