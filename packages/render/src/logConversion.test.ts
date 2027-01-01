import fs, { readdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CONVERTED_LOG_CURVES, createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import {
  clipLogConversion, convertLogPixel, displaySignal, gamutToRec709, LOG_C3_TRANSPORT, LOG_CURVES, logConversionFromParams, logConversionOf, logInputFilters, logLutFile, logLutText,
  setLogLutDirectory, type LogCurveId,
} from "./logConversion.js";
import { cameraColor, cameraXmlColor } from "./cameraMeta.js";
import { lutProblem } from "./lutFile.js";
import { buildFilterGraph, effectFilters, extractFrame, lutFileStamps, probeMedia, probeToAssetFields, renderTimelineFrameFFmpeg, resolveFfmpeg, runCapture, screenFrames, segmentKey } from "./index.js";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-log-"));
  setLogLutDirectory(join(dir, "luts"));
});
afterAll(async () => {
  setLogLutDirectory(undefined);
  await rm(dir, { recursive: true, force: true });
});

/** The signal each maker gives for 18% grey, as a legal-range fraction (code 64 is 0, code 940 is 1). */
const legal = (code: number) => (code - 64) / 876;
const GREY: Partial<Record<LogCurveId, number>> = {
  slog3: legal(420), vlog: legal(433), logc3: legal(400), clog3: 0.3434, clog2: 0.392, applelog: 0.4883, flog: legal(470),
};

describe("Log curves", () => {
  it("are the ones the model is told Scarlet converts", () => {
    expect(Object.values(LOG_CURVES).map(curve => curve.name).sort()).toEqual([...CONVERTED_LOG_CURVES].sort());
  });

  it("decode each maker's 18% grey to 0.18 of scene light", () => {
    for (const [id, signal] of Object.entries(GREY)) expect(LOG_CURVES[id as LogCurveId].decode(signal), id).toBeCloseTo(0.18, 2);
  });

  it("go up with the signal, without a jump at the joins", () => {
    for (const [id, curve] of Object.entries(LOG_CURVES)) {
      let last = -Infinity;
      for (let i = 0; i <= 1000; i++) {
        const value = curve.decode(i / 1000);
        expect(value, `${id} at ${i / 1000}`).toBeGreaterThanOrEqual(last - 1e-9);
        if (i) expect(value - last, `${id} at ${i / 1000}`).toBeLessThan(Math.max(0.005, Math.abs(value) * 0.05));
        last = value;
      }
    }
  });

  it("convert gamuts with the published matrices, keeping white white", () => {
    const cine = gamutToRec709("sgamut3cine");
    expect(cine.map(v => Number(v.toFixed(4)))).toEqual([1.6269, -0.5401, -0.0868, -0.1785, 1.4179, -0.2394, -0.0444, -0.1959, 1.2404]);
    for (const gamut of ["rec2020", "vgamut", "awg3", "cinemagamut"] as const) {
      const m = gamutToRec709(gamut);
      for (let row = 0; row < 3; row++) expect(m[row * 3]! + m[row * 3 + 1]! + m[row * 3 + 2]!).toBeCloseTo(1, 6);
    }
  });

  it("show 18% grey at about 42% and roll highlights into white", () => {
    expect(displaySignal(0.18)).toBeCloseTo(0.425, 2);
    expect(displaySignal(0)).toBe(0);
    expect(displaySignal(6)).toBe(1);
    expect(displaySignal(0.9)).toBeLessThan(1);
  });
});

describe("which conversion a clip gets", () => {
  const slog3 = { log: "S-Log3" };
  it("is the file's curve, in its gamut or the curve's usual one", () => {
    expect(logConversionOf(slog3)).toEqual({ curve: "slog3", gamut: "sgamut3cine" });
    expect(logConversionOf({ log: "S-Log3", gamut: "S-Gamut3" })).toEqual({ curve: "slog3", gamut: "sgamut3" });
    expect(logConversionOf({ log: "Apple Log", primaries: "bt2020" })).toEqual({ curve: "applelog", gamut: "rec2020" });
    expect(logConversionOf({ log: "RED Log" })).toBeUndefined();
    expect(logConversionOf({ log: "Log (log316)" })).toBeUndefined();
    expect(logConversionOf({ hdr: "hlg" })).toBeUndefined();
    expect(logConversionOf(undefined)).toBeUndefined();
  });

  it("follows the clip's own fromLog, and leaves a clip with its own LUT to it", () => {
    expect(clipLogConversion(slog3, [])).toEqual({ curve: "slog3", gamut: "sgamut3cine" });
    expect(clipLogConversion(slog3, [{ type: "fromLog", params: {}, enabled: false }])).toBeUndefined();
    expect(clipLogConversion(slog3, [{ type: "lut", params: { file: "look.cube" }, enabled: true }])).toBeUndefined();
    expect(clipLogConversion(slog3, [{ type: "lut", params: { file: "look.cube" }, enabled: false }])).toEqual({ curve: "slog3", gamut: "sgamut3cine" });
    expect(clipLogConversion(slog3, [{ type: "fromLog", params: {}, enabled: true }, { type: "lut", params: { file: "look.cube" }, enabled: true }]))
      .toEqual({ curve: "slog3", gamut: "sgamut3cine" });
    expect(clipLogConversion({}, [{ type: "fromLog", params: { curve: "slog2" }, enabled: true }])).toEqual({ curve: "slog2", gamut: "sgamut3" });
    expect(clipLogConversion({}, [{ type: "fromLog", params: {}, enabled: true }])).toBeUndefined();
    expect(logConversionFromParams({ curve: "Sony S-Log3", gamut: "S-Gamut3.Cine" })).toEqual({ curve: "slog3", gamut: "sgamut3cine" });
    expect(logConversionFromParams({ curve: "C-Log3", gamut: "Rec.709" })).toEqual({ curve: "clog3", gamut: "rec709" });
    expect(logConversionFromParams({ curve: "Mystery Log" })).toBeUndefined();
    expect(logConversionFromParams({ curve: "S-Log3", gamut: "Mystery Gamut" })).toBeUndefined();
  });
});

describe("the conversion LUT", () => {
  it("is a 33-point .cube FFmpeg can read", () => {
    const text = logLutText({ curve: "vlog", gamut: "vgamut" });
    expect(text).toContain("LUT_3D_SIZE 33");
    expect(lutProblem(text, ".cube")).toBeUndefined();
  });

  it("is there to read though a scanner on Windows holds it for a moment, and leaves no half of itself when it can't be saved", () => {
    const { platform } = process, folder = join(dir, "held-luts");
    const held = () => { throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }); };
    Object.defineProperty(process, "platform", { value: "win32" });
    const publish = vi.spyOn(fs, "renameSync").mockImplementationOnce(held);
    syncBuiltinESMExports();
    setLogLutDirectory(folder);
    try {
      const file = logLutFile({ curve: "slog3", gamut: "sgamut3cine" });
      expect(readdirSync(folder)).toEqual([file.slice(folder.length + 1)]);
      publish.mockImplementation(held);
      expect(() => logLutFile({ curve: "vlog", gamut: "vgamut" })).toThrow("EPERM");
      expect(readdirSync(folder)).toEqual([file.slice(folder.length + 1)]);
    } finally {
      setLogLutDirectory(join(dir, "luts"));
      publish.mockRestore();
      syncBuiltinESMExports();
      Object.defineProperty(process, "platform", { value: platform });
    }
  });

  it("brings a flat S-Log3 picture's grey, black and white back to normal levels", async () => {
    const [filter] = effectFilters([{ type: "fromLog", params: { curve: "S-Log3" }, enabled: true }], "video", { mediaRoot: dir, warn: () => {} });
    // Full-range grey levels in, as the 8-bit RGB a Log picture's black (code 95), grey (420) and 90% white (598) are.
    const level = async (code: number) => {
      const v = Math.round((code - 64) / 876 * 255);
      const hex = v.toString(16).padStart(2, "0").repeat(3);
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `color=c=0x${hex}:s=16x16:d=0.04,format=rgb24`,
        "-vf", `${filter},format=rgb24`, "-frames:v", "1", "-f", "rawvideo", "-"]);
      return stdout[0]! / 255;
    };
    expect(await level(95)).toBeLessThan(0.06);
    expect(await level(420)).toBeCloseTo(0.425, 1);
    expect(await level(598)).toBeGreaterThan(0.7);
  });
});

describe("a camera's own metadata", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?><NonRealTimeMeta xmlns="urn:schemas-professionalDisc:nonRealTimeMeta:ver.2.20">
    <AcquisitionRecord><Group name="CameraUnitMetadataSet">
      <Item name="CaptureGammaEquation" value="s-log3-cine"/><Item name="CaptureColorPrimaries" value="s-gamut3-cine"/>
    </Group></AcquisitionRecord></NonRealTimeMeta>`;

  it("names a Sony's Log curve and gamut, and nothing for its standard picture", () => {
    expect(cameraXmlColor(xml)).toEqual({ log: "S-Log3", gamut: "S-Gamut3.Cine" });
    expect(cameraXmlColor(xml.replace(/<Item name="CaptureColorPrimaries"[^>]*>/, ""))).toEqual({ log: "S-Log3", gamut: "S-Gamut3.Cine" });
    expect(cameraXmlColor(xml.replace("s-log3-cine", "s-log2").replace("s-gamut3-cine", "s-gamut"))).toEqual({ log: "S-Log2", gamut: "S-Gamut3" });
    expect(cameraXmlColor(xml.replace("s-log3-cine", "rec709"))).toBeUndefined();
  });

  it("is read from inside an MP4 and from the card's XML beside it, and probing reports it", async () => {
    const movie = join(dir, "C0001.MP4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=gray:s=64x36:r=25:d=0.2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", movie]);
    const plain = await probeMedia(movie);
    expect(plain.color).toEqual({ matrix: "unknown" });
    expect(probeToAssetFields(plain).color).toEqual({ matrix: "unknown", read: 6 });

    // The card's description beside the clip.
    await writeFile(join(dir, "C0001M01.XML"), xml);
    expect(await cameraColor(movie)).toEqual({ log: "S-Log3", gamut: "S-Gamut3.Cine" });

    // One inside the movie, as a box after its pictures.
    const inside = join(dir, "inside.mp4");
    const { readFile } = await import("node:fs/promises");
    const body = Buffer.from(xml, "utf8");
    const box = Buffer.alloc(8);
    box.writeUInt32BE(body.length + 8, 0);
    box.write("meta", 4, "latin1");
    await writeFile(inside, Buffer.concat([await readFile(movie), box, body]));
    const probed = await probeMedia(inside);
    expect(probed.color).toMatchObject({ log: "S-Log3", gamut: "S-Gamut3.Cine" });
    expect(probeToAssetFields(probed).color).toEqual({ log: "S-Log3", gamut: "S-Gamut3.Cine", read: 6 });
  });
});

describe("Log footage in the edit", () => {
  it("reads old LogC3 ProRes whose YUV frames declare an RGB matrix and reserved color tags", async () => {
    const file = join(dir, "camera.mov");
    // Reproduce the decoded frame metadata of an ALEXA ProRes 4444 sample. A seek also exercises
    // FFmpeg's automatic conversion before the input trim, ahead of the requested LUT.
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x96:r=10:d=0.8",
      "-c:v", "prores_ks", "-profile:v", "4444", "-q:v", "1", "-pix_fmt", "yuv444p10le", "-threads:v", "1",
      "-bsf:v", "prores_metadata=color_primaries=0:color_trc=0:colorspace=0", "-y", file]);
    const color = { log: "LogC", bitDepth: 12 };
    const log = logConversionOf(color);
    expect((await probeMedia(file)).repairYuvTags).toBe(true);
    expect(await logInputFilters(file, { log })).toEqual([LOG_C3_TRANSPORT]);
    const raw = await extractFrame(file, .3, { format: "png", width: 80 });
    const normal = await extractFrame(file, .3, { format: "png", width: 80, log });
    expect(raw.equals(normal)).toBe(false);
    // One of HD size is read as BT.709 first, and a newer FFmpeg then refuses it in other words.
    expect((await extractFrame(file, .3, { format: "png", width: 80, recording: { width: 1280, height: 720 } })).readUInt32BE(16)).toBe(80);
    const native = await extractFrame(file, .3, { format: "png", native: true, log });
    expect(native.readUInt32BE(16)).toBe(160);
    const count = await screenFrames(file, { start: 0, end: .5 }, { fps: 6, width: 64, height: 32, log }, () => {});
    expect(count).toBeGreaterThan(0);

    const project = createProject("Camera", { width: 160, height: 96, fps: 10 });
    project.media.push({ id: "cam", name: "Camera", kind: "video", path: file, ...probeToAssetFields(await probeMedia(file)), color });
    const timeline = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: .8 }]);
    const render = () => renderTimelineFrameFFmpeg(project, timeline, { start: .3, end: .4 }, dir, undefined, 80, { format: "png" });
    const converted = await render();
    for (const track of timeline.tracks) for (const clip of track.clips) if (clip.kind === "media") {
      clip.effects = [{ type: "grade", params: { exposure: .5 }, enabled: true }];
    }
    const graded = await render();
    expect(graded.readUInt32BE(16)).toBe(80);
    expect(graded.equals(converted)).toBe(false);
  });

  it("keeps a valid ProRes transport matrix even when the clip requests a LogC3 conversion", async () => {
    const file = join(dir, "valid-matrix.mov");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x96:r=10:d=0.8",
      "-c:v", "prores_ks", "-profile:v", "4444", "-q:v", "1", "-pix_fmt", "yuv444p10le", "-threads:v", "1",
      "-bsf:v", "prores_metadata=color_primaries=9:color_trc=14:colorspace=9", "-y", file]);
    const source = await probeMedia(file);
    expect(source.pixFmt).toBe("yuv444p12le");
    expect(source.repairYuvTags).toBeUndefined();
    const log = logConversionOf({ log: "LogC" })!;
    expect(await logInputFilters(file, { log })).toEqual([]);
    const frame = { format: "png" as const, width: 80 };
    const direct = await extractFrame(file, .3, { ...frame, lut: logLutFile(log) });
    expect(await extractFrame(file, .3, { ...frame, log })).toEqual(direct);
    const project = createProject("Camera", { width: 160, height: 96, fps: 10 });
    project.media.push({ id: "cam", name: "Camera", kind: "video", path: file, ...probeToAssetFields(source) });
    const timeline = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: .8 }]);
    for (const track of timeline.tracks) for (const clip of track.clips) if (clip.kind === "media") {
      clip.effects = [{ type: "fromLog", params: { curve: "LogC" }, enabled: true }];
    }
    const built = await buildFilterGraph(project, timeline, { start: .3, end: .4 }, { mediaRoot: dir, singleFrame: true });
    try {
      expect(built.graph).toContain("logc3-awg3");
      expect(built.graph).not.toContain(LOG_C3_TRANSPORT);
    } finally { await built.cleanup(); }
  });

  it("comes out in the finished video's own matrix, whichever one the camera recorded in", async () => {
    const signal = [155, 115, 85] as const, hex = signal.map(v => v.toString(16).padStart(2, "0")).join("");
    const expected = convertLogPixel({ curve: "applelog", gamut: "rec2020" }, [signal[0] / 255, signal[1] / 255, signal[2] / 255]).map(v => v * 255);
    for (const matrix of ["bt2020nc", "bt709"]) {
      const file = join(dir, `${matrix}.mkv`);
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `color=c=0x${hex}:s=160x96:r=10:d=1,format=gbrp`,
        "-vf", `scale=out_color_matrix=${matrix.replace("nc", "")}:out_range=tv,format=yuv420p10le,setparams=range=tv:colorspace=${matrix}`, "-c:v", "ffv1", "-y", file]);
      const project = createProject("Phone", { width: 160, height: 96, fps: 10 });
      project.media.push({ id: "cam", name: "Camera", kind: "video", path: file, ...probeToAssetFields(await probeMedia(file)), color: { log: "Apple Log" } });
      const built = await buildFilterGraph(project, timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 1 }]), { start: 0, end: .1 }, { mediaRoot: dir, pictureOnly: true });
      try {
        const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...built.args, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "yuv420p", "pipe:1"]);
        const [y, u, v] = [(stdout[160 * 48 + 80]! - 16) / 219, (stdout[160 * 96 + 80 * 24 + 40]! - 128) / 224, (stdout[160 * 120 + 80 * 24 + 40]! - 128) / 224];
        // Read back as every player reads it: Rec. 709.
        const shown = [y + 1.5748 * v, y - .1873 * u - .4681 * v, y + 1.8556 * u].map(n => n * 255);
        for (const [i, value] of shown.entries()) expect(Math.abs(value - expected[i]!), `${matrix}, ${"rgb"[i]}: ${shown} for ${expected}`).toBeLessThan(2.5);
      } finally { await built.cleanup(); }
    }
  }, 20_000);

  it("is converted first, once, and set apart in the cache by how it is converted", async () => {
    const file = join(dir, "cam.mkv");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=1", "-vf", "format=yuv420p10le", "-c:v", "ffv1", "-y", file]);
    const project = createProject("Log", { width: 160, height: 90, fps: 10 });
    project.media.push({ id: "cam", name: "Camera", kind: "video", path: file, ...probeToAssetFields(await probeMedia(file)), color: { log: "S-Log3", read: 2 } });
    const timeline = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 1 }]);
    const range = { start: 0, end: 1 };
    const withEffects = async (effects: { type: string; params: Record<string, unknown>; enabled: boolean }[]) => {
      const edited = structuredClone(timeline);
      for (const track of edited.tracks) for (const clip of track.clips) if (clip.kind === "media") clip.effects = effects;
      const built = await buildFilterGraph(project, edited, range, { mediaRoot: dir, quality: "delivery" });
      await built.cleanup();
      return { graph: built.graph, key: segmentKey(project, edited, range, "delivery") };
    };
    const plain = await withEffects([]);
    expect(plain.graph.match(/lut3d=/g)).toHaveLength(1);
    expect(plain.graph).toContain("slog3-sgamut3cine");
    const flat = await withEffects([{ type: "fromLog", params: {}, enabled: false }]);
    expect(flat.graph).not.toContain("lut3d=");
    expect(flat.key).not.toBe(plain.key);
    const own = await withEffects([{ type: "fromLog", params: { curve: "S-Log3", gamut: "S-Gamut3" }, enabled: true }, { type: "color", params: { saturation: 1.2 }, enabled: true }]);
    expect(own.graph.match(/lut3d=/g)).toHaveLength(1);
    expect(own.graph).toContain("slog3-sgamut3-");
    expect(own.graph.indexOf("lut3d=")).toBeLessThan(own.graph.indexOf("saturation"));
    expect(own.key).not.toBe(plain.key);
    // A file that names no curve is drawn as it was, with the same key.
    const { color: _color, ...unnamed } = project.media[0]!;
    const sdr = { ...project, media: [{ ...unnamed, color: { read: 2 } }] };
    const sdrGraph = await buildFilterGraph(sdr, timeline, range, { mediaRoot: dir, quality: "delivery" });
    await sdrGraph.cleanup();
    expect(sdrGraph.graph).not.toContain("lut3d=");
    expect(segmentKey(sdr, timeline, range, "delivery")).toBe(segmentKey({ ...project, media: [unnamed] }, timeline, range, "delivery"));

    // A camera's own LUT converts its footage instead. Deleted, it leaves the clip as if it never had one.
    const camera = structuredClone(timeline);
    for (const track of camera.tracks) for (const clip of track.clips) if (clip.kind === "media") clip.effects = [{ type: "lut", params: { file: "sony.cube" }, enabled: true }];
    const drawn = async () => {
      const built = await buildFilterGraph(project, camera, range, { mediaRoot: dir });
      await built.cleanup();
      const key = (p: typeof project) => segmentKey(p, camera, range, { quality: "delivery", luts: lutFileStamps(camera, dir) });
      return { luts: built.graph.match(/lut3d=file=(?:\\+.|[^\\:,])*/g), warnings: built.warnings, keyedByCurve: key(project) !== key(sdr) };
    };
    await writeFile(join(dir, "sony.cube"), logLutText({ curve: "slog3", gamut: "sgamut3cine" }));
    expect(await drawn()).toEqual({ luts: [expect.stringContaining("sony.cube")], warnings: [], keyedByCurve: false });
    await rm(join(dir, "sony.cube"));
    expect(await drawn()).toEqual({ luts: [expect.stringContaining("slog3-sgamut3cine")], warnings: [expect.stringContaining("deleted")], keyedByCurve: true });
    // A file that holds no LUT is left out the same way.
    await writeFile(join(dir, "sony.cube"), "LUT_3D_SIZE 2\n");
    expect(await drawn()).toEqual({ luts: [expect.stringContaining("slog3-sgamut3cine")], warnings: [expect.stringContaining("holds no LUT")], keyedByCurve: true });
  });
});
