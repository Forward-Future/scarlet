import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, gradeMaskWeight, gradePixel, gradeQualifierWeight, makeMediaClip, type Grade } from "@scarlet/timeline";
import { effectFilters, hasSdrGrade, hasSteppedSelection } from "./effects.js";
import { resolveFfmpeg, runCapture } from "./exec.js";
import { qualifierPlane } from "./gradeSelection.js";
import { buildFilterGraph } from "./graph.js";
import { renderRange } from "./render.js";
import { segmentKey } from "./segmentKey.js";
import { renderFullCached } from "./segments.js";

// A computer with room for the steps of a range (`takesSteps`), whatever this one has.
const computer = vi.hoisted(() => ({ gb: 16 }));
vi.mock("node:os", async load => ({ ...await load<typeof import("node:os")>(), totalmem: () => computer.gb * 1024 ** 3 }));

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

  it.each<{ qualifier: NonNullable<Grade["qualifier"]>; steps: boolean }>([
    { qualifier: { hue: 30, width: 30 }, steps: true }, { qualifier: { hue: 355, width: 20 }, steps: true }, { qualifier: { hue: 0, width: 8 }, steps: true },
    { qualifier: { hue: 200, width: 5 }, steps: true }, { qualifier: { hue: 90, width: 120 }, steps: true }, { qualifier: { hue: 60, width: 25 }, steps: true }, { qualifier: { hue: 140, width: 180, softness: 1 }, steps: true }, { qualifier: { hue: 60, width: 60, invert: true }, steps: true },
    { qualifier: { luma: [.3, .6] }, steps: true }, { qualifier: { luma: [0, .4] }, steps: true }, { qualifier: { saturation: [.2, .8] }, steps: true }, { qualifier: { saturation: [.5, 1], invert: true }, steps: true },
    { qualifier: { hue: 30, width: 40, saturation: [.1, 1], luma: [.2, .9] }, steps: true }, { qualifier: { hue: 300, width: 40, saturation: [0, 1] }, steps: true },
    { qualifier: { saturation: [.1, .7], luma: [.2, .9], invert: true }, steps: true },
    // One bit either way could select a pixel or not, or show in ten bits.
    { qualifier: { hue: 200, width: 30, softness: 0 }, steps: false }, { qualifier: { hue: 200, width: .5 }, steps: false }, { qualifier: { luma: [.4, .41] }, steps: false }, { qualifier: { hue: 200, width: 4 }, steps: false },
  ])("weighs every colour of a range as its formula does ($qualifier)", async ({ qualifier, steps }) => {
    // Shades of eight bits and finer ones, two channels alike, grays, pure colours, and very dark or pale ones.
    const size = 128, count = size * size, picture = new Uint16Array(count * 3);
    let seed = 1;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let i = 0; i < count; i++) {
      let rgb = [random(), random(), random()];
      const kind = i % 8;
      if (kind < 3) rgb = rgb.map(v => Math.round(v * 255) / 255);
      else if (kind === 3) rgb[(i >> 3) % 3] = rgb[((i >> 3) + 1) % 3]!;
      else if (kind === 4) rgb.fill(rgb[0]!);
      else if (kind === 5) rgb = rgb.map(Math.round);
      else rgb = rgb.map(v => kind === 6 ? v * .02 : .5 + v * .01);
      [1, 2, 0].forEach((c, plane) => { picture[plane * count + i] = Math.round(rgb[c]! * 65535); });
    }
    const plane = qualifierPlane(qualifier, 1, "test");
    const draw = async (filter: string) => samples((await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "rawvideo", "-pix_fmt", "gbrp16le", "-s", `${size}x${size}`, "-i", "-",
      "-vf", filter, "-f", "rawvideo", "-pix_fmt", "gray16le", "-"], { stdin: Buffer.from(picture.buffer) })).stdout);
    const drawn = await draw(plane);
    expect(drawn.length).toBe(count);
    let furthest = 0, ends = 0;
    for (let i = 0; i < count; i++) {
      const rgb = [picture[2 * count + i]! / 65535, picture[i]! / 65535, picture[count + i]! / 65535];
      const weight = 65535 * gradeQualifierWeight(qualifier, rgb), off = Math.abs(drawn[i]! - weight);
      furthest = Math.max(furthest, off);
      if (weight === 0 || weight === 65535) ends = Math.max(ends, off);
    }
    // Three quarters of a level of a ten-bit picture's 1023. What is wholly in or out of the range stays so.
    expect(furthest).toBeLessThan(steps ? 48 : 1.001);
    expect(ends).toBeLessThanOrEqual(2);
    expect(plane.includes("geq")).toBe(!steps);
    // Before 6.0, `threshold` took two equal values the other way. Swapping both pairs does the same here.
    const older = plane.replace(/(\[\w+\])(\[\w+\])(\[\w+\])(\[\w+\])threshold/g, "$2$1$4$3threshold");
    if (older !== plane) expect(await draw(older)).toEqual(drawn);
  });

  it("draws a small single picture by the formula and a video of any size in steps", async () => {
    const project = createProject("Color", { width: 160, height: 96, fps: 10 });
    const drawn = async (width: number, height: number, singleFrame: boolean) => {
      project.media = [{ id: "m", kind: "video", name: "Camera", path: "clip.mp4", width, height, fps: 10, hasAlpha: false }];
      const timeline = emptyTimeline(project.id);
      timeline.tracks[0]!.clips = [makeMediaClip("m", 0, 1, 0, { effects: [effect({ exposure: .3, qualifier: { hue: 30, width: 30 } })] })];
      const graph = await buildFilterGraph(project, timeline, { start: 0, end: 1 }, { mediaRoot: dir, width, height, singleFrame });
      try { return [...graph.pictures.values()].some(picture => picture.steps.join().includes("geq")) ? "formula" : "steps"; } finally { await graph.cleanup(); }
    };
    expect(await drawn(640, 360, true)).toBe("formula");
    expect(await drawn(1920, 1080, true)).toBe("steps");
    expect(await drawn(640, 360, false)).toBe("steps");
  });

  it("names saved pictures anew only where a range is weighed in steps", () => {
    const project = createProject("Color", { width: 160, height: 96, fps: 10 });
    project.media.push({ id: "m", kind: "video", name: "Camera", path: "clip.mp4", width: 160, height: 96, fps: 10, hasAlpha: false });
    const changed = (params: Grade, enabled = true) => {
      const timeline = emptyTimeline(project.id);
      timeline.tracks[0]!.clips = [makeMediaClip("m", 0, 1, 0, { effects: [{ ...effect(params), enabled }] })];
      const [now, before] = [undefined, true].map(previousSelection => segmentKey(project, timeline, { start: 0, end: 1 }, { quality: "preview", pictureOnly: true, previousSelection }));
      expect(hasSteppedSelection([{ ...effect(params), enabled }])).toBe(now !== before);
      return now !== before;
    };
    expect(changed({ exposure: .3, qualifier: { hue: 30, width: 30 } })).toBe(true);
    expect(changed({ exposure: .3, qualifier: { hue: 30, width: 30 } }, false)).toBe(false);
    expect(changed({ exposure: .3, qualifier: { hue: 30, width: 30, softness: 0 } })).toBe(false);
    expect(changed({ exposure: .3 })).toBe(false);
    expect(changed({ exposure: .3, mask: { keyframes: [{ time: 0, box: [0, 0, .5, .5] }, { time: 1, box: [.5, .5, 1, 1] }] } })).toBe(false);
  });

  it("keeps to the formula, and to the names of its pictures, on a computer with little memory", async () => {
    const params: Grade = { exposure: .3, qualifier: { hue: 30, width: 40, saturation: [.1, 1], luma: [.2, .9] } };
    const project = createProject("Color", { width: 160, height: 96, fps: 10 });
    project.media.push({ id: "m", kind: "video", name: "Camera", path: "clip.mp4", width: 160, height: 96, fps: 10, hasAlpha: false });
    const timeline = emptyTimeline(project.id);
    timeline.tracks[0]!.clips = [makeMediaClip("m", 0, 1, 0, { effects: [effect(params)] })];
    const key = (previousSelection?: boolean) => segmentKey(project, timeline, { start: 0, end: 1 }, { quality: "preview", pictureOnly: true, previousSelection });
    const before = key(true);
    try {
      // What a computer sold with 12 or 16 GB says it has is a little less.
      for (const [gb, steps] of [[7.8, false], [8, false], [11.6, true], [15.5, true]] as const) {
        computer.gb = gb;
        expect(filters(params).includes("geq"), `${gb} GB`).toBe(!steps);
        // The name says which of the two drew it, so sections of both never end up in one video.
        expect(key() === before, `${gb} GB`).toBe(!steps);
      }
      // 8K footage is graded at its own size, and takes four times as much.
      project.media[0] = { ...project.media[0]!, width: 7680, height: 4320 };
      const large = key(true);
      for (const [gb, steps] of [[16, false], [32, false], [48, true]] as const) {
        computer.gb = gb;
        const graph = await buildFilterGraph(project, timeline, { start: 0, end: 1 }, { mediaRoot: dir, width: 160, height: 90 });
        try { expect([...graph.pictures.values()].some(picture => picture.steps.join().includes("geq")), `${gb} GB, 8K`).toBe(!steps); } finally { await graph.cleanup(); }
        expect(key() === large, `${gb} GB, 8K`).toBe(!steps);
      }
    } finally { computer.gb = 16; }
  });

  it("draws a finished video of joined sections as one uncut render, with a range that changes over the edit", async () => {
    const project = createProject("Color", { width: 160, height: 96, fps: 10 });
    await ff("-f", "lavfi", "-i", "gradients=s=160x96:r=10:d=6:c0=red:c1=blue:c2=green:c3=yellow:n=4:speed=0.05:seed=3", "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
      "-c:v", "libx264", "-qp", "0", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv", join(dir, "moving.mp4"));
    project.media.push({ id: "m", kind: "video", name: "Camera", path: "moving.mp4", width: 160, height: 96, fps: 10, duration: 6, hasAudio: false });
    const ranges: Grade["qualifier"][] = [{ hue: 30, width: 40, saturation: [.1, 1], luma: [.1, .9] }, { hue: 220, width: 45 }, undefined, { luma: [0, .45] }, { hue: 90, width: 100, invert: true }, { hue: 30, width: 30, softness: 0 }];
    const timeline = emptyTimeline(project.id);
    // The clips change in the middle of a section, not where two of them meet.
    timeline.tracks[0]!.clips = ranges.map((qualifier, i) => makeMediaClip("m", i * .9, (i + 1) * .9, i * .9, { effects: [effect({ exposure: .8, saturation: 1.6, qualifier })] }));
    const lossless = { name: "libx264", args: ["-qp", "0", "-preset", "ultrafast"], pixelFormat: "yuv420p", cacheKey: "lossless" };
    const options = { mediaRoot: dir, tempDir: dir, quality: "delivery" as const, engine: "ffmpeg" as const, videoEncoder: lossless };
    const pictures = async (name: string) => {
      const cache = await mkdtemp(join(dir, "sections-")), file = join(dir, `${name}.mp4`);
      const { segments } = await renderFullCached(project, timeline, cache, file, { ...options, segmentSeconds: 1, concurrency: 2 });
      expect(segments.length).toBeGreaterThan(3);
      return ff("-i", file, "-map", "0:v", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-");
    };
    const joined = await pictures("joined"), uncut = join(dir, "uncut.mp4");
    expect(joined.length).toBe(54 * 160 * 96 * 1.5);
    await renderRange(project, timeline, { start: 0, end: 5.4 }, uncut, { ...options, pictureOnly: true });
    expect((await ff("-i", uncut, "-f", "rawvideo", "-pix_fmt", "yuv420p", "-")).equals(joined)).toBe(true);
    // A computer with little memory draws the whole of it by the formula, as before the steps.
    computer.gb = 8;
    try {
      const formula = await pictures("formula");
      let furthest = 0;
      for (let i = 0; i < joined.length; i++) furthest = Math.max(furthest, Math.abs(joined[i]! - formula[i]!));
      expect(formula.length).toBe(joined.length);
      expect(furthest).toBeLessThanOrEqual(1);
    } finally { computer.gb = 16; }
  }, 60_000);

  // FFmpeg 9 leaves half of each thread's last row empty as it drops the transparency of a 16-bit RGB picture.
  it.each<[string, "card" | "camera", Grade, Grade?]>([
    ["a graphic, by brightness", "card", { exposure: .5, qualifier: { luma: [.2, .9] } }],
    ["a graphic, where the range takes in black", "card", { exposure: .5, qualifier: { luma: [0, .3] } }],
    ["a graphic, by color and saturation", "card", { exposure: .5, qualifier: { hue: 24, width: 90, saturation: [.2, 1] } }],
    ["a recording with another effect first", "camera", { exposure: .5, qualifier: { hue: 24, width: 20 } }, { contrast: 1.05 }],
    ["a recording with a range first", "camera", { exposure: .3, qualifier: { luma: [.2, .9] } }, { exposure: .2, qualifier: { hue: 24, width: 30 } }],
  ])("corrects every row of one color alike in steps in %s", async (_, source, grade, first) => {
    const card = source === "card", path = card ? "solid.mov" : "solid.mp4";
    await ff("-f", "lavfi", "-i", `color=0xd07030:s=322x180:r=10:d=1,format=${card ? "yuva444p10le" : "yuv420p"}`,
      ...(card ? ["-c:v", "prores_ks", "-profile:v", "4444"] : ["-c:v", "libx264"]), join(dir, path));
    const project = createProject("Color", { width: 322, height: 180, fps: 10 });
    project.media.push({ id: "m", kind: card ? "graphic" : "video", name: "Solid", path, width: 322, height: 180, fps: 10, hasAlpha: card });
    const timeline = emptyTimeline(project.id), effects = [...(first ? [effect(first)] : []), effect(grade)];
    expect(hasSteppedSelection([effect(grade)])).toBe(true);
    timeline.tracks[0]!.clips = [makeMediaClip("m", 0, 1, 0, { effects })];
    const graph = await buildFilterGraph(project, timeline, { start: 0, end: .2 }, { mediaRoot: dir, tempDir: dir, pictureOnly: true });
    try {
      // One row was lost for each thread, so it asks for four on any computer.
      const { stdout, stderr } = await runCapture(resolveFfmpeg(), ["-v", "verbose", "-filter_complex_threads", "4", ...graph.args, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
      expect(stdout.length).toBe(322 * 180 * 3);
      const off = [];
      for (let y = 0; y < 180; y++) for (let x = 0; x < 322; x++) {
        if ([0, 1, 2].some(c => Math.abs(stdout[3 * (322 * y + x) + c]! - stdout[c]!) > 8)) { off.push(`row ${y} from ${x}`); break; }
      }
      expect(off).toEqual([]);
      // Nor does it ask an FFmpeg without the fault for that conversion.
      expect(stderr.toString().split("\n").filter(line => /fmt:gbrap(1\d)[lb]e .*-> .*fmt:gbrp\1[lb]e|fmt:gbrp(1\d)[lb]e .*-> .*fmt:gbrap\2[lb]e/.test(line))).toEqual([]);
    } finally { await graph.cleanup(); }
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
