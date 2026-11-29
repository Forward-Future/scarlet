import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lookLutText, lookPixel, normalizeLook } from "./lookLut.js";
import { clipLogConversion, convertLogPixel } from "./logConversion.js";
import { lutProblem } from "./lutFile.js";
import { extractFrame, resolveFfmpeg, runCapture } from "./index.js";

const grey = (v: number) => [v, v, v] as const;
const close = (a: readonly number[], b: readonly number[], digits = 3) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, digits));

describe("a look", () => {
  it("left neutral changes nothing", () => {
    for (const rgb of [[0, 0, 0], [1, 1, 1], [0.2, 0.5, 0.8], [0.45, 0.45, 0.45]] as const) close(lookPixel({}, rgb), rgb);
    expect(normalizeLook({ contrast: 0, saturation: 1, warmth: 0.2, shadowTint: { hue: 180, amount: 0 } })).toEqual({ warmth: 0.2 });
  });

  it("does what its settings say", () => {
    const [r, , b] = lookPixel({ warmth: 0.5 }, grey(0.5));
    expect(r).toBeGreaterThan(0.5);
    expect(b).toBeLessThan(0.5);
    const [cr, cg, cb] = lookPixel({ saturation: 0 }, [0.8, 0.3, 0.2]);
    expect(cr).toBeCloseTo(cg, 6);
    expect(cg).toBeCloseTo(cb, 6);
    // Contrast pulls tones away from mid grey and leaves black and white.
    expect(lookPixel({ contrast: 0.5 }, grey(0.25))[0]).toBeLessThan(0.25);
    expect(lookPixel({ contrast: 0.5 }, grey(0.75))[0]).toBeGreaterThan(0.75);
    expect(lookPixel({ contrast: -0.5 }, grey(0.25))[0]).toBeGreaterThan(0.25);
    close(lookPixel({ contrast: 1 }, grey(0)), grey(0));
    close(lookPixel({ contrast: 1 }, grey(1)), grey(1));
    expect(lookPixel({ fade: 0.1 }, grey(0))[0]).toBeCloseTo(0.1, 6);
    expect(lookPixel({ exposure: 1 }, grey(0.3))[0]).toBeGreaterThan(0.35);
    expect(lookPixel({ shadows: 0.5 }, grey(0.2))[0]).toBeGreaterThan(0.2);
    expect(lookPixel({ highlights: -0.5 }, grey(0.8))[0]).toBeLessThan(0.8);
    // Teal in the shadows, orange in the highlights.
    const [sr, , sb] = lookPixel({ shadowTint: { hue: 190, amount: 0.8 }, highlightTint: { hue: 30, amount: 0.8 } }, grey(0.15));
    expect(sb).toBeGreaterThan(sr);
    const [hr, , hb] = lookPixel({ shadowTint: { hue: 190, amount: 0.8 }, highlightTint: { hue: 30, amount: 0.8 } }, grey(0.85));
    expect(hr).toBeGreaterThan(hb);
  });

  it("can convert a camera's Log first, in the same LUT", () => {
    const signal = [0.4, 0.4, 0.4] as const;
    close(lookPixel({}, signal, { curve: "slog3", gamut: "sgamut3cine" }), convertLogPixel({ curve: "slog3", gamut: "sgamut3cine" }, signal));
  });

  it("is a .cube FFmpeg can read, saying what made it", () => {
    const text = lookLutText({ warmth: 0.2, contrast: -0.2 }, "Warm soft");
    expect(text).toContain('TITLE "Warm soft"');
    expect(text).toContain('"warmth":0.2');
    expect(lutProblem(text, ".cube")).toBeUndefined();
  });

  it("on Log footage goes after the conversion, unlike a LUT that converts", () => {
    const slog3 = { log: "S-Log3" };
    expect(clipLogConversion(slog3, [{ type: "lut", params: { file: "looks/Warm-abc.cube" }, enabled: true }])).toEqual({ curve: "slog3", gamut: "sgamut3cine" });
    expect(clipLogConversion(slog3, [{ type: "lut", params: { file: "luts/Sony-abc.cube" }, enabled: true }])).toBeUndefined();
  });

  it("can be seen on a source frame before it goes on clips", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-look-"));
    try {
      const movie = join(dir, "grey.mp4"), lut = join(dir, "bw.cube");
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=0xc04020:s=64x36:r=25:d=0.2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", movie]);
      await writeFile(lut, lookLutText({ saturation: 0 }, "Black and white"));
      const chroma = async (jpeg: Buffer) => {
        const file = join(dir, "f.jpg");
        await writeFile(file, jpeg);
        const { stderr } = await runCapture(resolveFfmpeg(), ["-hide_banner", "-i", file, "-vf", "signalstats,metadata=print", "-f", "null", "-"]);
        return Number(/signalstats\.SATAVG=([\d.]+)/.exec(stderr.toString())?.[1]);
      };
      expect(await chroma(await extractFrame(movie, 0.1, { width: 64 }))).toBeGreaterThan(20);
      expect(await chroma(await extractFrame(movie, 0.1, { width: 64, lut }))).toBeLessThan(3);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
