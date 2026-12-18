import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject, makeMediaClip, timelineFromKeepRanges } from "@scarlet/timeline";
import { describe, expect, it, vi } from "vitest";
import * as exec from "./exec.js";
import { runFfmpeg } from "./exec.js";
import { closeNativeFrames, nativeFrameBinary } from "./nativeFrames.js";
import { probeMedia, probeToAssetFields } from "./probe.js";
import { renderFullCached } from "./segments.js";

// Exercise the bundled codec and worker together. The middle reversed shot needs
// the reference graph. The last shot needs FFmpeg's SDR grade before Metal.
describe.runIf(process.platform === "darwin" && process.arch === "arm64" && !!nativeFrameBinary())("Apple HDR movies", () => {
  it.each(["hlg", "pq"] as const)("joins native and reference %s pictures without a clock or format change", async hdr => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-hdr-movie-"));
    try {
      const project = createProject("HDR", { width: 640, height: 360, fps: 30 });
      for (const id of ["camera", "sdr"]) {
        const path = join(dir, id + ".mp4");
        const wide = id === "camera";
        const transfer = wide ? (hdr === "hlg" ? 18 : 16) : 1;
        const color = wide ? 9 : 1;
        await runFfmpeg(["-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=1", "-f", "lavfi", "-i", "sine=d=1:r=48000",
          "-c:v", "hevc_videotoolbox", "-allow_sw", "0", "-pix_fmt", wide ? "p010le" : "nv12", "-profile:v", wide ? "main10" : "main",
          "-b:v", "4M", "-tag:v", "hvc1", "-bsf:v", `hevc_metadata=colour_primaries=${color}:transfer_characteristics=${transfer}:matrix_coefficients=${color}`,
          "-c:a", "aac", path]);
        project.media.push({ id, name: id, path, kind: "video", ...probeToAssetFields(await probeMedia(path)) });
      }
      const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 1 }]);
      timeline.tracks[0]!.clips.push(makeMediaClip("sdr", 0, 1, 1), makeMediaClip("sdr", 0, 1, 2, { reverse: true }),
        makeMediaClip("sdr", 0, 1, 3, { effects: [{ type: "color", enabled: true, params: { contrast: 1.04 } }] }));
      const output = join(dir, "movie.mp4");
      let native = 0;
      const result = await renderFullCached(project, timeline, join(dir, "cache"), output, {
        mediaRoot: dir, quality: "delivery", best: true, accelerateHdrExports: true, engine: "scarlet", hwaccel: "auto",
        segmentSeconds: 1, concurrency: 1, onNativeFrames: count => { native += count; },
      });
      expect(native).toBe(90);
      expect(result.warnings).toEqual([]);
      expect(await probeMedia(output)).toMatchObject({ videoCodec: "hevc", videoCodecTag: "hvc1", pixFmt: "yuv420p10le",
        videoFrameCount: 120, duration: 4, color: { hdr, bitDepth: 10, primaries: "bt2020" } });
      await runFfmpeg(["-xerror", "-i", output, "-f", "null", "-"]);

      // Previews follow the engine and hardware choices without enabling faster exports.
      const preview = join(dir, "preview.mp4");
      let previewFrames = 0;
      await renderFullCached(project, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 1 }]),
        join(dir, "cache"), preview, { mediaRoot: dir, quality: "preview", height: 180, hdrPreview: true,
          engine: "scarlet", hwaccel: "auto", onNativeFrames: count => { previewFrames += count; } });
      expect(previewFrames).toBe(30);
      expect(await probeMedia(preview)).toMatchObject({ height: 180, videoFrameCount: 30, duration: 1, color: { hdr, bitDepth: 10 } });

      if (hdr === "hlg") {
        // A previous OS or encoder revision can have left incompatible cached sections.
        const capture = exec.runCapture;
        let seen = 0;
        vi.spyOn(exec, "runCapture").mockImplementation(async (bin, args, options) => {
          const probe = await capture(bin, args, options);
          if (args.includes("-show_data_hash") && ++seen === 2) return { ...probe, stdout: Buffer.from("1/15360,SHA256:changed") };
          return probe;
        });
        const retry = await renderFullCached(project, timeline, join(dir, "cache"), join(dir, "retry.mp4"), {
          mediaRoot: dir, quality: "delivery", best: true, accelerateHdrExports: true, engine: "scarlet", hwaccel: "auto",
          segmentSeconds: 1, concurrency: 1,
        });
        expect(retry.warnings).toContain("HDR sections used different video settings. Rebuilt the picture with FFmpeg.");
        expect(retry.rendered).toBe(4);
        await runFfmpeg(["-xerror", "-i", join(dir, "retry.mp4"), "-f", "null", "-"]);
      }
    } finally {
      vi.restoreAllMocks();
      closeNativeFrames();
      await rm(dir, { force: true, recursive: true });
    }
  }, 30_000);
});
