import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as exec from "./exec.js";
import { ClipMask, createProject, makeMediaClip, makeTrack, timelineFromKeepRanges, Transform, type MediaClip } from "@scarlet/timeline";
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

  it("takes a Log curve from what the camera wrote, and not from a title, a comment or a description", () => {
    const sdr = { color_transfer: "bt709", color_primaries: "bt709", pix_fmt: "yuv420p" };
    for (const [key, words] of Object.entries({ title: "S-Log3 explained in 5 minutes", TITLE: "How to clear a drain clog", comment: "Graded from C-Log3", description: "Shot in S-Log3 and graded",
      synopsis: "N-Log or HLG?", keywords: "drone, D-Log", artist: "My Morning Flog", album: "Slog through winter", purl: "https://example.com/apple-log-vs-hdr", "com.apple.quicktime.title": "Apple Log vs HDR" })) {
      expect(pictureColorOf(sdr, { [key]: words }), key).toBeUndefined();
      expect(pictureColorOf({ ...sdr, tags: { [`${key}-eng`]: words } }), `${key}-eng`).toBeUndefined();
    }
    expect(pictureColorOf({ pix_fmt: "yuv422p10le", tags: { title: "C-Log3 or not", "com.arri.camera.ColorGammaSxS": "LOG-C" } })).toEqual({ log: "LogC", bitDepth: 10 });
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

  it("matches Apple’s SDR rendering of iPhone HLG neutrals and a warm colour", async () => {
    const tags = { "com.apple.quicktime.make": "Apple", "com.apple.quicktime.model": "iPhone 15 Pro" };
    const look = pictureColorOf({ color_transfer: "arib-std-b67" }, tags)?.sdrLook;
    expect(look).toBe("iphone");
    expect(pictureColorOf({ color_transfer: "smpte2084" }, tags)?.sdrLook).toBeUndefined();
    expect(pictureColorOf({ color_transfer: "bt709" }, tags)?.sdrLook).toBeUndefined();
    const filters = toneMapChain("hlg", true, look);
    expect(filters).toEqual(toneMapChain("hlg", false, look));
    // 10-bit limited-range patches. AVAssetImageGenerator forceSDR, measured in Rec.709 movie codes.
    for (const [y, u, v, rgb] of [[502, 512, 512, [88, 88, 88]], [721, 512, 512, [145, 145, 145]],
      [553, 425, 629, [180, 69, 55]]] as const) {
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i",
        `nullsrc=s=32x32,format=yuv420p10le,geq=lum=${y}:cb=${u}:cr=${v},setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=arib-std-b67`,
        "-vf", [...filters, "scale=in_color_matrix=bt709:out_range=pc"].join(","), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
      rgb.forEach((value, channel) => expect(Math.abs(stdout[channel]! - value)).toBeLessThanOrEqual(5));
    }
  });

  it("converts light and primaries in one step, to the same picture as in two", async () => {
    if (!await canZscale()) return;
    for (const [hdr, look, transfer] of [["hlg", undefined, "arib-std-b67"], ["hlg", "samsung", "arib-std-b67"], ["pq", undefined, "smpte2084"]] as const) {
      const once = toneMapChain(hdr, true, look), [light, float, ...rest] = once;
      expect(once.filter(step => step.startsWith("zscale="))).toHaveLength(2);
      const twice = [light!.replace(":p=bt709", ""), float!, "zscale=p=bt709", ...rest];
      const [one, two] = await Promise.all([once, twice].map(async steps => (await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i",
        `testsrc2=s=320x180:r=5:d=1,noise=alls=60:allf=t,format=yuv420p10le,setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=${transfer}`,
        "-vf", steps.join(","), "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"])).stdout));
      expect(one!.length).toBe(5 * 320 * 180 * 1.5);
      expect(one!.equals(two!)).toBe(true);
    }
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
      await runCapture(ffmpeg, [...bars, "-vf", "format=yuv420p", "-c:v", "ffv1", "-metadata", "title=S-Log3 explained in 5 minutes", sdr]);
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
      expect(probeToAssetFields(await probeMedia(sdr)).color).toEqual({ matrix: "unknown", read: 6 });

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
      expect(sdrGraph.graph).not.toMatch(/zscale|tonemap|lut3d|bt2020/);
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
        // Without zscale, the clip is made as BT.2100 says and read as zscale reads one, which takes strong colours a little darker.
        expect(Math.abs(yavg - reference.yavg)).toBeLessThan(reference.yavg * (zscale ? 0.1 : 0.12));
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
          // Lose the session, or FFmpeg itself, after one good section. The retry must replace both pictures.
          const run = exec.runFfmpeg;
          for (const [name, code, said, killedBy] of [["busy", 1, "[hevc_videotoolbox @ 0x1] cannot create compression session", null], ["crashed", null, "", "SIGSEGV"]] as const) {
            let sections = 0;
            const worker = vi.spyOn(exec, "runFfmpeg").mockImplementation(async (args, options) => {
              if (args.includes("hevc_videotoolbox") && ++sections === 2) throw new exec.FfmpegError(name, ffmpeg, args, code, said, true, killedBy);
              return run(args, options);
            });
            try {
              const retry = await renderFullCached(project, timeline, join(dir, name), join(dir, `${name}.mp4`), fast);
              expect(retry).toMatchObject({ encoder: result.encoder, rendered: 2 });
              expect(retry.warnings).toContain("Hardware HDR export failed. Retried in software.");
            } finally { worker.mockRestore(); }
          }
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
  });
});

describe("Original quality HDR beside a transition, a blend, a pack or a blurred region", () => {
  let dir: string, project: ReturnType<typeof createProject>, packs: Record<string, string>;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "scarlet-hdr-steps-"));
    project = createProject("HDR steps", { width: 768, height: 96, fps: 10 });
    // A slope of 256 of ten bits' steps, and the two pictures that leave what they are blended with as it is.
    for (const [id, lum] of [["slope", "400+floor(X/3)"], ["white", "940"], ["black", "64"]] as const) {
      const file = join(dir, `${id}.mkv`);
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `nullsrc=s=768x96:r=10:d=2.5,format=yuv420p10le,geq=lum='${lum}':cb=512:cr=512,` +
        "setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=smpte2084", "-c:v", "ffv1",
        "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc", "-color_range", "tv", file]);
      project.media.push({ id, name: id, kind: "video", path: file, ...probeToAssetFields(await probeMedia(file)) });
    }
    packs = { clear: join(dir, "clear.mov"), dark: join(dir, "dark.mp4") };
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=black@0:s=96x54:r=10:d=1,format=rgba", "-c:v", "png", packs.clear!,
      "-f", "lavfi", "-i", "color=c=black:s=96x54:r=10:d=1", "-map", "1:v", "-c:v", "libx264", "-pix_fmt", "yuv420p", packs.dark!]);
  });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  const pack = (packId: string, packMode: "alpha" | "screen" | "luma") => ({ transitionIn: { type: "pack", packId, packMode } });
  const region = (params: object) => ({ region: { left: 0.1, top: 0.05, right: 0.3, bottom: 0.3, ...params } });
  it.each(Object.entries({
    ...Object.fromEntries(["dissolve", "wipe", "slide", "whip", "blur", "zoom", "spin", "light", "burn"].map(type => [`a ${type}`, { transitionIn: { type } }])),
    "a zoom out": { transitionIn: { type: "zoom", direction: "out" } },
    "a see-through pack": pack("clear", "alpha"), "a pack of light": pack("dark", "screen"), "a pack’s matte": pack("dark", "luma"),
    "a layer on Screen": { over: "black", blendMode: "screen" }, "a layer on Multiply": { over: "white", blendMode: "multiply" }, "a layer on Add": { over: "black", blendMode: "add" },
    "a blurred region": region({}), "a blurred region with round corners": region({ cornerRadius: 0.2 }), "a pixelated region": region({ mode: "pixelate" }),
  } as Record<string, { transitionIn?: object; over?: string; blendMode?: "screen" | "multiply" | "add"; region?: object }>))("keeps every step of a ten-bit slope around %s", async (_name, { transitionIn, over, blendMode, region }) => {
    const timeline = timelineFromKeepRanges(project.id, "slope", [{ start: 0.5, end: 1.5 }]);
    timeline.tracks[0]!.clips.push(makeMediaClip("slope", 0.5, 2, 1, transitionIn ? { transitionIn: { direction: "left", duration: 0.4, ...transitionIn } as MediaClip["transitionIn"] }
      : { effects: region ? [{ type: "spotBlur", enabled: true, params: { ...region } }] : [] }));
    if (over) timeline.tracks.splice(1, 0, { ...makeTrack("video", "V2", "v2"), clips: [makeMediaClip(over, 0, 2.5, 0, { blendMode })] });
    const built = await buildFilterGraph(project, timeline, { start: 0, end: 2.5 }, { mediaRoot: dir, pictureOnly: true, outputHdr: "pq", transitionPacks: packs, pictureFilter: "crop=768:2:0:48" });
    try {
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...built.args, "-f", "rawvideo", "-pix_fmt", "yuv420p10le", "-"]);
      const size = 768 * 2 * 3;
      expect(stdout.length / size).toBe(25);
      // A picture before the join and one well after it. Eight bits keep 65 of the 256 steps.
      const steps = [2, 20].map(frame => new Set(Array.from({ length: 768 }, (_, x) => stdout.readUInt16LE(frame * size + x * 2))).size);
      expect(Math.min(...steps), steps.join()).toBeGreaterThan(250);
    } finally { await built.cleanup(); }
  });
});

describe("Original quality HDR with a layer that isn't solid", () => {
  // Wide enough for FFmpeg to share a picture among many threads.
  const W = 640, H = 360;
  let dir: string, project: ReturnType<typeof createProject>;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "scarlet-hdr-layers-"));
    project = createProject("HDR layers", { width: W, height: H, fps: 10 });
    const hdr = "setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=smpte2084";
    const hdrFile = ["-c:v", "ffv1", "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc", "-color_range", "tv"];
    const flat = (lum: number | string, alpha?: number) => [`nullsrc=s=${W}x${H}:r=10:d=1,format=${alpha === undefined ? "yuv420p10le" : "yuva420p10le"},geq=lum='${lum}':cb=512:cr=512${alpha === undefined ? "" : `:a=${alpha}`},${hdr}`, ...hdrFile];
    // Soft slopes of colour, so that nothing but the way a layer is put in can change them.
    const slopes = "lum='100+80*X/W':cb='100+56*Y/H':cr='156-56*X/W'";
    const files: Record<string, string[]> = {
      "black.mkv": flat(64), "white.mkv": flat(940), "bright.mkv": flat(700), "mist.mkv": flat("if(mod(floor(X/4),2),400,720)", 614),
      "hdr.mkv": [`nullsrc=s=${W}x${H}:r=10:d=1,format=yuv420p10le,geq=lum='400+320*X/W':cb='400+224*Y/H':cr='624-224*X/W',${hdr}`, ...hdrFile],
      "sdr.mkv": [`nullsrc=s=${W}x${H}:r=10:d=1,format=yuv420p,geq=${slopes},setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709`, "-c:v", "ffv1"],
      "photo.png": [`nullsrc=s=${W}x${H}:r=10:d=1,format=rgba,geq=r='90+120*X/W':g='160-60*Y/H':b='110+60*Y/H':a='255*clip(1.2*X/W,0,1)'`, "-frames:v", "1"],
    };
    for (const [name, [source, ...encode]] of Object.entries(files)) {
      const file = join(dir, name), id = name.split(".")[0]!;
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", source!, ...encode, file]);
      const probe = await probeMedia(file);
      project.media.push({ id, name: id, kind: id === "photo" ? "image" : id === "mist" ? "graphic" : "video", path: file, ...probeToAssetFields(probe) });
    }
  });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  /** The third picture of `clip` over `ground`, in ten bits. */
  const picture = async (ground: string, clip: MediaClip) => {
    const timeline = timelineFromKeepRanges(project.id, ground, [{ start: 0, end: 1 }]);
    timeline.tracks.splice(1, 0, { ...makeTrack("video", "V2", "v2"), clips: [clip] });
    const built = await buildFilterGraph(project, timeline, { start: 0, end: 1 }, { mediaRoot: dir, pictureOnly: true, outputHdr: "pq" });
    try {
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...built.args, "-frames:v", "3", "-f", "rawvideo", "-pix_fmt", "yuv420p10le", "-"]);
      expect(stdout.length).toBe(W * H * 3 * 3);
      return new Uint16Array(stdout.buffer.slice(stdout.byteOffset + W * H * 3 * 2, stdout.byteOffset + stdout.length));
    } finally { await built.cleanup(); }
  };
  const layer = (id: string, more: Partial<MediaClip> = {}) => makeMediaClip(id, 0, 1, 0, more);
  /** The part of two pictures' brightness and of their colour that is more than a few of ten bits' steps apart. */
  const apart = (a: Uint16Array, b: Uint16Array, steps: number) => [[0, W * H], [W * H, a.length]].map(([from, to]) =>
    a.subarray(from, to).reduce((n, value, i) => n + (Math.abs(value - b[from! + i]!) > steps ? 1 : 0), 0) / (to! - from!));
  const round = Transform.parse({ scale: 0.6, cornerRadius: 0.2 });

  it.each([
    ["an ordinary clip", "sdr", {}], ["a photo with a see-through side", "photo", {}],
    ["a half see-through HDR clip", "hdr", { opacity: 0.5 }], ["a half see-through ordinary clip", "sdr", { opacity: 0.5 }],
    ["a small HDR clip with round corners", "hdr", { transform: round }], ["a turned HDR clip", "hdr", { transform: Transform.parse({ scale: 0.5, rotation: 30 }) }],
    ["an HDR clip that fades in", "hdr", { videoFadeIn: 0.5 }], ["a masked HDR clip", "hdr", { mask: ClipMask.parse({ shape: "circle", radius: 0.5, feather: 0.2 }) }],
  ] as [string, string, Partial<MediaClip>][])("blends %s at its full strength", async (_name, id, more) => {
    // Screen leaves a layer over black as it is, and so does Multiply over white.
    for (const [ground, blendMode] of [["black", "screen"], ["white", "multiply"]] as const) {
      const plain = await picture(ground, layer(id, more));
      expect(new Set(plain.subarray(0, W * H)).size, "the layer shows").toBeGreaterThan(20);
      const [brightness, colour] = apart(await picture(ground, layer(id, { ...more, blendMode })), plain, 6);
      expect(brightness, blendMode).toBeLessThan(0.0001);
      // Along its outline a layer shares colour samples with what is around it.
      expect(colour, blendMode).toBeLessThan(0.02);
    }
  });

  it("puts a blended layer on the very row it is moved to", async () => {
    const seen = await picture("black", layer("bright", { transform: Transform.parse({ scale: 0.5, y: 1 / H }), blendMode: "screen" }));
    const rows = Array.from({ length: H }, (_, y) => y).filter(y => seen[y * W + W / 2]! > 100);
    // Before 6.1 FFmpeg has a colour for every four pixels of these pictures at best, and so puts them on even rows only.
    const [, major, minor] = /version\s+n?(\d+)\.(\d+)/i.exec(await exec.ffmpegVersion()) ?? [];
    const down = Number(major) < 6 || Number(major) === 6 && Number(minor) < 1 ? 0 : 1;
    expect([rows[0], rows.at(-1)]).toEqual([H / 4 + down, H * 3 / 4 - 1 + down]);
  });

  it("asks for nothing that an FFmpeg from before 6.1 doesn't know when it blends a layer", async () => {
    const timeline = timelineFromKeepRanges(project.id, "black", [{ start: 0, end: 1 }]);
    timeline.tracks.splice(1, 0, { ...makeTrack("video", "V2", "v2"), clips: [layer("hdr", { blendMode: "screen", transform: Transform.parse({ scale: 0.5, shadow: true }) })] });
    const built = await buildFilterGraph(project, timeline, { start: 0, end: 1 }, { mediaRoot: dir, pictureOnly: true, outputHdr: "pq" });
    await built.cleanup();
    // It refuses the whole picture over a value of overlay's `format` that came later, such as yuv444p10.
    const formats = [...built.graph.matchAll(/overlay=(?:'[^']*'|[^',;\n])*:format=(\w+)/g)].map(([, format]) => format);
    expect(formats.length).toBeGreaterThan(3);
    expect(["auto", "yuv420", "yuv420p10", "yuv422", "yuv422p10", "yuv444", "rgb", "gbrp"]).toEqual(expect.arrayContaining(formats));
  });

  it.each([
    ["round corners", { ...round }], ["a slant", { scale: 0.6, rotation: 20 }], ["a slight turn", { scale: 0.5, rotation: 1 }],
  ])("draws no line between a bright clip with %s and its shadow", async (_name, transform) => {
    // A shadow of the ground's own colour cannot be seen.
    for (const [ground, color] of [["black", "#000000"], ["white", "#ffffff"]] as const) {
      const plain = await picture(ground, layer("bright", { transform: Transform.parse(transform) }));
      const shadowed = await picture(ground, layer("bright", { transform: Transform.parse({ ...transform, shadow: { color, opacity: 0.6 } }) }));
      for (const part of apart(shadowed, plain, 4)) expect(part, color).toBeLessThan(0.0001);
    }
  });

  it.each([[3, 0.5], [90.66, 0.0929]])("keeps every column of a bright clip turned by %s degrees with a shadow", async (rotation, scale) => {
    // The shadow is dark on dark: all that shows is the clip.
    const lit = async (more: object = {}) => (await picture("black", layer("bright", { transform: Transform.parse({ scale, rotation, ...more }) }))).subarray(0, W * H).reduce((n, value) => n + (value > 300 ? 1 : 0), 0);
    const plain = await lit();
    expect(plain).toBeGreaterThan(1500);
    expect(Math.abs(await lit({ shadow: { color: "#000000", opacity: 0.6 } }) - plain)).toBeLessThan(6);
  });

  it("hides a region of a see-through HDR picture as well as one of any other", async () => {
    // Fine stripes 320 steps apart, at 60 percent. The blurred region over them leaves 29 percent of them in the layer.
    const seen = await picture("black", layer("mist", { effects: [{ type: "spotBlur", enabled: true, params: { left: 0.2, top: 0.2, right: 0.8, bottom: 0.8, cornerRadius: 0.2 } }] }));
    const contrast = (row: number) => { const part = seen.subarray(row * W + W * 0.4, row * W + W * 0.6); return Math.max(...part) - Math.min(...part); };
    expect(contrast(20), "beside the region").toBeGreaterThan(180);
    expect(contrast(H / 2), "in the region").toBeLessThan(90);
  });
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
  });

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
  });
});
