import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as exec from "./exec.js";
import { createProject, makeMediaClip, timelineFromKeepRanges } from "@scarlet/timeline";
import { convertTransfer } from "./hdrConversion.js";
import { canZscale, pictureColorOf, storedColors, toneMapChain } from "./hdr.js";
import { buildFilterGraph, extractFrame, makeProxy, outputSize, renderFullCached, probeMedia, probeToAssetFields, renderRange, resolveFfmpeg, runCapture, segmentKey } from "./index.js";

it("tells how an ordinary recording is stored, where that isn't the video's way", () => {
  const recording = { pix_fmt: "yuv420p", color_range: "tv", color_space: "bt709" };
  expect(storedColors(recording)).toEqual({});
  expect(storedColors({ ...recording, color_range: undefined })).toEqual({});
  expect(storedColors({ ...recording, color_range: "pc" })).toEqual({ range: "full" });
  expect(storedColors({ pix_fmt: "yuvj420p", color_space: "bt470bg" })).toEqual({ range: "full", matrix: "bt470bg" });
  expect(storedColors({ ...recording, color_space: "smpte170m" })).toEqual({ matrix: "smpte170m" });
  expect(storedColors({ pix_fmt: "yuv420p10le" })).toEqual({ matrix: "unknown" });
  // Pictures that aren't stored as brightness and colour.
  expect(storedColors({ pix_fmt: "gbrp", color_range: "pc" })).toEqual({});
  expect(storedColors({ pix_fmt: "rgb24" })).toEqual({});
  expect(storedColors(undefined)).toEqual({});
});

describe("pictureColorOf", () => {
  it("reads HDR from the transfer tag", () => {
    expect(pictureColorOf({ color_transfer: "arib-std-b67", color_primaries: "bt2020", pix_fmt: "yuv420p10le" }))
      .toEqual({ hdr: "hlg", primaries: "bt2020", transfer: "arib-std-b67", bitDepth: 10 });
    expect(pictureColorOf({ color_transfer: "smpte2084", color_primaries: "bt2020", bits_per_raw_sample: "10" }))
      .toEqual({ hdr: "pq", primaries: "bt2020", transfer: "smpte2084", bitDepth: 10 });
  });

  it("reports nothing for an ordinary SDR picture, tagged or not", () => {
    expect(pictureColorOf({ pix_fmt: "yuv420p" })).toBeUndefined();
    expect(pictureColorOf({ color_transfer: "bt709", color_primaries: "bt709", pix_fmt: "yuv420p" })).toBeUndefined();
    expect(pictureColorOf({ color_transfer: "unknown", color_primaries: "unknown", pix_fmt: "rgb48le" })).toBeUndefined();
  });

  it("names a camera Log curve from the transfer or the file's metadata, without guessing from prose", () => {
    expect(pictureColorOf({ color_transfer: "log316", pix_fmt: "yuv420p" })).toEqual({ log: "Log (log316)", transfer: "log316" });
    expect(pictureColorOf({ color_transfer: "vlog", pix_fmt: "yuv422p10le" })).toEqual({ log: "V-Log", transfer: "vlog", bitDepth: 10 });
    expect(pictureColorOf({ pix_fmt: "yuv422p10le" }, { "com.sony.capture.gamma": "s-log3-cine" })).toEqual({ log: "S-Log3", bitDepth: 10 });
    expect(pictureColorOf({ color_primaries: "bt2020", pix_fmt: "yuv422p10le", tags: { "com.apple.proapps.cameraLog": "Apple Log" } }))
      .toEqual({ log: "Apple Log", primaries: "bt2020", bitDepth: 10 });
    expect(pictureColorOf({ pix_fmt: "yuv420p", tags: { handler_name: "Core Media Video" } }, { comment: "the camera's log of the day" })).toBeUndefined();
  });

  it("reads Panasonic's V-Log from its metadata, and not from a video titled as a vlog", () => {
    expect(pictureColorOf({ pix_fmt: "yuv420p10le" }, { "com.panasonic.Semi-Pro.metadata.xml": "<CaptureGamma>V-Log</CaptureGamma>" }))
      .toEqual({ log: "V-Log", bitDepth: 10 });
    expect(pictureColorOf({ color_transfer: "bt709", color_primaries: "bt709", pix_fmt: "yuv420p" }, { title: "Tokyo Vlog", comment: "daily vlog" }))
      .toBeUndefined();
  });

  it("follows a Samsung phone's own look for its HLG recordings, from the keys its camera writes", () => {
    const hlg = { color_transfer: "arib-std-b67", color_primaries: "bt2020", pix_fmt: "yuv420p10le" };
    expect(pictureColorOf(hlg, { "com.android.version": "17", "com.samsung.android.utc_offset": "-0500" }))
      .toEqual({ hdr: "hlg", sdrLook: "samsung", primaries: "bt2020", transfer: "arib-std-b67", bitDepth: 10 });
    expect(pictureColorOf(hlg, { "com.android.manufacturer": "samsung", "com.android.model": "SM-S938U" })?.sdrLook).toBe("samsung");
    expect(pictureColorOf(hlg, { "com.android.manufacturer": "NotSamsung" })?.sdrLook).toBeUndefined();
    // Another phone, a camera or an edited copy keeps BT.2408's SDR, and so does Samsung's HDR10+ (PQ).
    expect(pictureColorOf(hlg, { "com.android.manufacturer": "Google" })?.sdrLook).toBeUndefined();
    expect(pictureColorOf(hlg, { "com.apple.quicktime.make": "Apple" })?.sdrLook).toBeUndefined();
    expect(pictureColorOf(hlg)?.sdrLook).toBeUndefined();
    expect(pictureColorOf({ ...hlg, color_transfer: "smpte2084" }, { "com.samsung.android.utc_offset": "-0500" })?.sdrLook).toBeUndefined();
  });
});

describe("toneMapChain", () => {
  it("adds nothing for SDR and tone-maps HDR with zimg, or with a colour LUT without it", () => {
    expect(toneMapChain(undefined, true)).toEqual([]);
    expect(toneMapChain("hlg", true)[0]).toContain("tin=arib-std-b67");
    expect(toneMapChain("pq", true)[0]).toContain("tin=smpte2084");
    expect(toneMapChain("pq", true)).toContain("zscale=t=bt709:m=bt709:r=tv");
    expect(toneMapChain("hlg", false)).toContainEqual(expect.stringMatching(/^lut3d=/));
  });

  it("shows HLG as BT.2408 pairs it with SDR, and a Samsung phone's recording as the phone shows it", () => {
    expect(toneMapChain("hlg", true).join(",")).toMatch(/npl=203,.*tonemap=mobius:param=0\.5:desat=0:peak=4\.9261/);
    expect(toneMapChain("hlg", true, "samsung").join(",")).toMatch(/npl=400,.*tonemap=hable:desat=0:peak=2\.5000/);
    expect(toneMapChain("pq", true, "samsung")).toEqual(toneMapChain("pq", true));
    expect(toneMapChain("hlg", false, "samsung")).not.toEqual(toneMapChain("hlg", false));
  });
});

describe("HDR sources", () => {
  const stats = async (file: string) => {
    const { stderr } = await runCapture(resolveFfmpeg(), ["-hide_banner", "-i", file, "-vf", "format=yuv420p,signalstats,metadata=print", "-frames:v", "1", "-f", "null", "-"]);
    const read = (key: string) => Number(new RegExp(`signalstats\\.${key}=([\\d.]+)`).exec(stderr.toString())?.[1]);
    return { yavg: read("YAVG"), sat: read("SATAVG") };
  };

  it("are tone-mapped to SDR in previews, frames and renders, and SDR sources are left as they were", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-hdr-"));
    try {
      const ffmpeg = resolveFfmpeg(), zscale = await canZscale();
      const sdr = join(dir, "sdr.mkv"), hlg = join(dir, "hlg.mkv");
      const bars = ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=1"];
      await runCapture(ffmpeg, [...bars, "-vf", "format=yuv420p", "-c:v", "ffv1", sdr]);
      if (zscale) {
        // The SDR picture as an HLG camera would record it: BT.2020, the HLG curve, 10 bits.
        await runCapture(ffmpeg, [...bars, "-vf", "format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv," +
          "zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt2020:t=arib-std-b67:m=bt2020nc:r=tv:npl=203,format=yuv420p10le",
          "-c:v", "ffv1", "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc", hlg]);
      } else {
        await runCapture(ffmpeg, [...bars, "-vf", ["setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv", ...convertTransfer("sdr", "hlg")].join(","), "-c:v", "ffv1", "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc", hlg]);
      }
      const probe = await probeMedia(hlg);
      expect(probe.color).toMatchObject({ hdr: "hlg", primaries: "bt2020" });
      expect(probeToAssetFields(await probeMedia(sdr)).color).toEqual({ matrix: "unknown", read: 4 });

      const project = createProject("HDR", { width: 160, height: 90, fps: 10 });
      const asset = { id: "cam", name: "HLG", kind: "video" as const, path: hlg, ...probeToAssetFields(probe) };
      project.media.push(asset);
      const timeline = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 1 }]);
      const range = { start: 0, end: 1 };
      const graph = await buildFilterGraph(project, timeline, range, { mediaRoot: dir, quality: "delivery" });
      expect(graph.graph).toContain(zscale ? "tonemap=" : "lut3d=");
      await graph.cleanup();

      // An SDR source's graph and cache key don't change, with or without its recorded colour.
      const plain = createProject("SDR", { width: 160, height: 90, fps: 10 });
      plain.id = project.id;
      plain.media.push({ id: "cam", name: "SDR", kind: "video", path: sdr, ...probeToAssetFields(await probeMedia(sdr)) });
      const sdrGraph = await buildFilterGraph(plain, timeline, range, { mediaRoot: dir, quality: "delivery" });
      expect(sdrGraph.graph).not.toMatch(/zscale|tonemap|bt2020/);
      await sdrGraph.cleanup();
      // Nor are the sections of an ordinary recording made again when its colour is read.
      const { color: _color, ...uncoloured } = plain.media[0]!;
      expect(segmentKey({ ...plain, media: [{ ...uncoloured, color: { read: 4 } }] }, timeline, range, "delivery")).toBe(segmentKey({ ...plain, media: [uncoloured] }, timeline, range, "delivery"));
      // An HDR source's sections are made again once its colour is known.
      const { color: _hdr, ...unread } = asset;
      expect(segmentKey(project, timeline, range, "delivery")).not.toBe(segmentKey({ ...project, media: [unread] }, timeline, range, "delivery"));

      const fallback = join(dir, "fallback.mkv");
      await runCapture(ffmpeg, ["-v", "error", "-i", hlg, "-vf", toneMapChain("hlg", false).join(","), "-c:v", "ffv1", fallback]);
      expect((await probeMedia(fallback)).color?.hdr).toBeUndefined();
      const reference = await stats(sdr);
      const untreated = await stats(hlg);
      const rendered = join(dir, "out.mp4");
      await renderRange(project, timeline, range, rendered, { mediaRoot: dir, quality: "delivery", hwaccel: "none" });
      const proxy = join(dir, "proxy.mp4");
      await makeProxy(hlg, proxy, { height: 90, hwaccel: "none" });
      const frame = join(dir, "frame.jpg");
      await writeFile(frame, await extractFrame(hlg, 0.5, { width: 160, hdr: "hlg" }));
      expect((await readFile(frame)).length).toBeGreaterThan(100);
      for (const file of [rendered, proxy, fallback]) {
        const { yavg, sat } = await stats(file);
        // Read as BT.709, the HLG picture keeps under half its colour. Tone-mapped, it is close to the SDR it was made from.
        expect(untreated.sat).toBeLessThan(reference.sat * 0.5);
        expect(sat).toBeGreaterThan(reference.sat * 0.75);
        expect(Math.abs(yavg - reference.yavg)).toBeLessThan(reference.yavg * 0.1);
      }

      // A Samsung phone's own recording is shown as the phone shows it: below the SDR it was made at 203 nits from,
      // with room above for highlights, but not crushed, and with its colour for its brightness. Its sections are its own.
      const tagged = join(dir, "tagged.mkv"), phoneProxy = join(dir, "phone-proxy.mp4");
      await runCapture(ffmpeg, ["-v", "error", "-i", hlg, "-c", "copy", "-metadata", "com.android.manufacturer=Samsung", tagged]);
      const phoneColor = probeToAssetFields(await probeMedia(tagged)).color;
      expect(phoneColor).toMatchObject({ hdr: "hlg", sdrLook: "samsung" });
      await makeProxy(tagged, phoneProxy, { height: 90, hwaccel: "none" });
      const samsung = { ...project, media: [{ ...asset, color: phoneColor }] };
      expect(segmentKey(samsung, timeline, range, "delivery")).not.toBe(segmentKey(project, timeline, range, "delivery"));
      const phoneRendered = join(dir, "samsung.mp4"), phoneFallback = join(dir, "samsung.mkv");
      await renderRange(samsung, timeline, range, phoneRendered, { mediaRoot: dir, quality: "delivery", hwaccel: "none" });
      await runCapture(ffmpeg, ["-v", "error", "-i", hlg, "-vf", toneMapChain("hlg", false, "samsung").join(","), "-c:v", "ffv1", phoneFallback]);
      const phone = await Promise.all([phoneRendered, phoneFallback, phoneProxy].map(stats));
      for (const { yavg, sat } of phone) {
        expect(sat / yavg).toBeGreaterThan(reference.sat / reference.yavg * 0.6);
        expect(yavg).toBeGreaterThan(reference.yavg * 0.55);
        expect(yavg).toBeLessThan(reference.yavg * 0.9);
      }
      expect(Math.abs(phone[2]!.yavg - phone[0]!.yavg)).toBeLessThan(phone[0]!.yavg * 0.05);
      // A build without zscale shows the same picture.
      expect(Math.abs(phone[1]!.yavg - phone[0]!.yavg)).toBeLessThan(phone[0]!.yavg * 0.05);
      for (const file of [proxy, rendered, fallback]) {
        const tags = (await probeMedia(file)).raw as { streams: Array<{ codec_type: string; color_transfer?: string }> };
        expect(tags.streams.find(s => s.codec_type === "video")?.color_transfer).toBe("bt709");
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 120_000);
});

describe("portrait HDR playback and export", () => {
  it("budgets by the short edge, without upscaling small clips or changing explicit export heights", () => {
    const phone = createProject("phone", { width: 1080, height: 1920 }).settings;
    expect(outputSize(phone, "preview")).toEqual({ width: 540, height: 960 });
    expect(outputSize({ ...phone, width: 1920, height: 1080 }, "preview")).toEqual({ width: 960, height: 540 });
    expect(outputSize({ ...phone, width: 360, height: 640 }, "preview")).toEqual({ width: 360, height: 640 });
    expect(outputSize(phone, "preview", undefined, 720)).toEqual({ width: 406, height: 720 });
  });

  it.each(["hlg", "pq"] as const)("keeps %s picture levels and ten-bit tags through a cut and SDR section", async hdr => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-hdr-export-"));
    try {
      const ffmpeg = resolveFfmpeg(), tag = hdr === "hlg" ? "arib-std-b67" : "smpte2084";
      const file = join(dir, "ramp.mkv"), white = join(dir, "white.mkv");
      const source = ["-v", "error", "-f", "lavfi", "-i"];
      await runCapture(ffmpeg, [...source, "nullsrc=s=512x96:r=10:d=1,format=yuv420p10le,geq=lum='64+X*876/511':cb=512:cr=512",
        "-vf", "setparams=range=tv:color_primaries=bt2020:colorspace=bt2020nc:color_trc=" + tag,
        "-c:v", "ffv1", "-color_primaries", "bt2020", "-color_trc", tag, "-colorspace", "bt2020nc", file]);
      await runCapture(ffmpeg, [...source, "color=white:s=512x96:r=10:d=1", "-c:v", "ffv1", white]);
      const project = createProject("HDR", { width: 512, height: 96, fps: 10 });
      for (const [id, path] of [["cam", file], ["white", white]] as const) {
        project.media.push({ id, name: id, kind: "video", path, ...probeToAssetFields(await probeMedia(path)) });
      }
      const timeline = timelineFromKeepRanges(project.id, "cam", [{ start: 0.2, end: 0.7 }]);
      timeline.tracks[0]!.clips.push(makeMediaClip("white", 0, 0.5, 0.5));
      const options = { mediaRoot: dir, quality: "delivery" as const, best: true, segmentSeconds: 0.5, hwaccel: "none" as const };
      const out = join(dir, "original.mp4"), cache = join(dir, "cache");
      const result = await renderFullCached(project, timeline, cache, out, options);
      expect(result.rendered).toBe(2);
      const probe = await probeMedia(out);
      expect(probe.color).toMatchObject({ hdr, primaries: "bt2020", transfer: tag, bitDepth: 10 });
      expect(probe.pixFmt).toBe("yuv420p10le");
      if (result.encoder === "libx265") expect(probe.videoCodecTag).toBe("hvc1");
      const row = async (time: string) => {
        const { stdout } = await runCapture(ffmpeg, ["-v", "error", "-ss", time, "-i", out, "-frames:v", "1",
          "-vf", "crop=512:2:0:48", "-pix_fmt", "yuv420p10le", "-f", "rawvideo", "-"]);
        return Array.from({ length: 512 }, (_, x) => stdout.readUInt16LE(x * 2));
      };
      const ramp = await row("0.1");
      for (const x of [0, 100, 256, 444, 511]) expect(Math.abs(ramp[x]! - (64 + x * 876 / 511))).toBeLessThan(10);
      // 203 nits is roughly 75% HLG or 58% PQ, well below peak white.
      expect(Math.abs((await row("0.8"))[256]! - (hdr === "hlg" ? 721 : 573))).toBeLessThan(12);
      const preview = join(dir, "preview.mp4");
      const previewOptions = { ...options, quality: "preview" as const, best: false, height: 96 };
      await renderFullCached(project, timeline, cache, preview, previewOptions);
      expect((await probeMedia(preview)).color?.hdr).toBeUndefined();
      if (result.encoder === "libx265") {
        for (const hwaccel of ["none", "auto"] as const) {
          const file = join(dir, hwaccel + ".mp4");
          await renderFullCached(project, timeline, cache, file, { ...previewOptions, hdrPreview: true, hwaccel });
          const picture = await probeMedia(file);
          expect(picture.color).toMatchObject({ hdr, primaries: "bt2020", transfer: tag, bitDepth: 10 });
          expect(picture.videoCodecTag).toBe("hvc1");
        }
      }
      const fast = { ...options, hwaccel: "auto" as const, accelerateHdrExports: true };
      if (process.platform === "darwin") {
        const mac = join(dir, "mac.mp4");
        const encoded = await renderFullCached(project, timeline, cache, mac, fast);
        const picture = await probeMedia(mac);
        expect(picture.color).toMatchObject({ hdr, primaries: "bt2020", transfer: tag, bitDepth: 10 });
        if (encoded.encoder === "hevc_videotoolbox") {
          expect(encoded.rendered).toBe(2);
          expect(picture.videoCodecTag).toBe("hvc1");
          // Lose the session after one good section. The retry must replace both pictures.
          const run = exec.runFfmpeg;
          let sections = 0;
          const worker = vi.spyOn(exec, "runFfmpeg").mockImplementation(async (args, options) => {
            if (args.includes("hevc_videotoolbox") && ++sections === 2)
              throw new exec.FfmpegError("busy", ffmpeg, args, 1, "[hevc_videotoolbox @ 0x1] cannot create compression session");
            return run(args, options);
          });
          try {
            const retry = await renderFullCached(project, timeline, join(dir, "fresh"), join(dir, "retry.mp4"), fast);
            expect(retry).toMatchObject({ encoder: result.encoder, rendered: 2 });
            expect(retry.warnings).toContain("Hardware HDR export failed. Retried in software.");
          } finally { worker.mockRestore(); }
        } else {
          // A Mac without a Main 10 session reuses the software sections from above.
          expect(encoded.encoder).toBe(result.encoder);
          expect(encoded.warnings.join(" ")).toMatch(/software/);
        }
      }
      const sdr = join(dir, "sdr.mp4");
      await renderFullCached(project, timeline, cache, sdr, { ...fast, exportRange: { start: 0.5, end: 1 } });
      expect((await probeMedia(sdr)).color?.hdr).toBeUndefined();
      const high = join(dir, "high.mp4");
      await renderFullCached(project, timeline, cache, high, { ...options, best: false });
      expect((await probeMedia(high)).color?.hdr).toBeUndefined();
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 60_000);
});

describe("Original quality HDR with a colour grade", () => {
  // An inverting look: wherever it runs, its result depends on the values it is given.
  const invert = ["LUT_3D_SIZE 2", ...[0, 1].flatMap(b => [0, 1].flatMap(g => [0, 1].map(r => `${1 - r} ${1 - g} ${1 - b}`)))].join("\n") + "\n";
  const fixture = async (dir: string) => {
    const ffmpeg = resolveFfmpeg();
    const file = join(dir, "hlg.mkv");
    await runCapture(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "nullsrc=s=128x32:r=10:d=1,format=yuv420p10le,geq=lum='64+X*876/127':cb='512+X':cr='640-X'",
      "-vf", "setparams=range=tv:color_primaries=bt2020:colorspace=bt2020nc:color_trc=arib-std-b67",
      "-c:v", "ffv1", "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc", file]);
    await writeFile(join(dir, "invert.cube"), invert);
    const project = createProject("HDR grade", { width: 128, height: 32, fps: 10 });
    project.media.push({ id: "cam", name: "cam", kind: "video", path: file, ...probeToAssetFields(await probeMedia(file)) });
    const timeline = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 1 }]);
    const clip = timeline.tracks[0]!.clips[0]!;
    if (clip.kind !== "media") throw new Error("expected a media clip");
    return { project, timeline, clip, range: { start: 0, end: 0.5 } };
  };
  const clipChain = (graph: string) => graph.split("\n").find(line => line.startsWith("[0:v]"))!;

  it("tone-maps a graded HDR clip to SDR before its look, then converts it to HDR as an SDR clip is", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-hdr-grade-"));
    try {
      const { project, timeline, clip, range } = await fixture(dir);
      const toneMap = toneMapChain("hlg", await canZscale()).join(",");
      const toHdr = convertTransfer("sdr", "hlg", true).join(",");
      for (const effects of [
        [{ type: "lut", params: { file: "invert.cube" }, enabled: true }],
        [{ type: "color", params: { saturation: 1.4, warmth: 0.3 }, enabled: true }],
        [{ type: "blur", params: { sigma: 2 }, enabled: true }, { type: "lut", params: { file: "invert.cube" }, enabled: true }],
      ]) {
        clip.effects = effects;
        const built = await buildFilterGraph(project, timeline, range, { mediaRoot: dir, pictureOnly: true, outputHdr: "hlg" });
        await built.cleanup();
        const chain = clipChain(built.graph);
        const grade = effects.at(-1)!.type === "lut" ? chain.indexOf("invert.cube") : chain.indexOf("eq=");
        expect(chain.indexOf(toneMap)).toBeGreaterThanOrEqual(0);
        expect(chain.indexOf(toneMap)).toBeLessThan(grade);
        expect(chain.indexOf(toHdr)).toBeGreaterThan(grade);
      }
      // A grade the SDR version tone-maps to sees the same picture in the HDR one.
      clip.effects = [{ type: "lut", params: { file: "invert.cube" }, enabled: true }];
      const frame = async (outputHdr?: "hlg", after = "") => {
        const built = await buildFilterGraph(project, timeline, range, { mediaRoot: dir, pictureOnly: true, outputHdr,
          pictureFilter: `${after}crop=128:2:0:16,format=yuv420p10le` });
        try {
          const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...built.args, "-frames:v", "1", "-f", "rawvideo", "-"]);
          return Array.from({ length: 128 }, (_, x) => stdout.readUInt16LE(x * 2));
        } finally { await built.cleanup(); }
      };
      const hdr = await frame("hlg");
      const sdrToHdr = await frame(undefined, convertTransfer("sdr", "hlg").join(",") + ",");
      for (const x of [0, 32, 64, 96, 127]) expect(Math.abs(hdr[x]! - sdrToHdr[x]!)).toBeLessThan(12);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 60_000);

  it("keeps the full HDR signal of a clip with no grade, or with only a disabled one or an effect of another kind", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-hdr-grade-"));
    try {
      const { project, timeline, clip, range } = await fixture(dir);
      const toneMap = toneMapChain("hlg", await canZscale()).join(",");
      for (const effects of [
        [],
        [{ type: "lut", params: { file: "invert.cube" }, enabled: false }],
        [{ type: "blur", params: { sigma: 2 }, enabled: true }, { type: "grain", params: { amount: 0.2 }, enabled: true }],
      ]) {
        clip.effects = effects;
        const built = await buildFilterGraph(project, timeline, range, { mediaRoot: dir, pictureOnly: true, outputHdr: "hlg" });
        await built.cleanup();
        const chain = clipChain(built.graph);
        expect(chain).not.toContain(toneMap);
        expect(chain).not.toContain("sdr-hlg");
        expect(chain).not.toContain("invert.cube");
      }
      // In PQ output the HLG picture is converted, as it was, without going through SDR.
      clip.effects = [{ type: "blur", params: { sigma: 2 }, enabled: true }];
      const pq = await buildFilterGraph(project, timeline, range, { mediaRoot: dir, pictureOnly: true, outputHdr: "pq" });
      await pq.cleanup();
      expect(clipChain(pq.graph)).toContain("hlg-pq");
      expect(clipChain(pq.graph)).not.toContain(toneMap);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 60_000);
});
