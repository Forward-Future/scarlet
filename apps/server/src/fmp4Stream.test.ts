import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveFfmpeg, resolveFfprobe, runCapture } from "@scarlet/render";
import { fmp4StreamArgs, parseFmp4Start, serveFmp4Stream } from "./fmp4Stream.js";
import { HttpError } from "./errors.js";

describe("fmp4Stream", () => {
  let dir: string;
  let h264Mp4: string;
  let pcmMov: string;
  let invalidFile: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "scarlet-fmp4-"));
    h264Mp4 = join(dir, "clip.mp4");
    pcmMov = join(dir, "camera.mov");
    invalidFile = join(dir, "not-video.txt");
    writeFileSync(invalidFile, "plain text, not media");

    const ffmpeg = resolveFfmpeg();
    await runCapture(ffmpeg, [
      "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=4",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
      "-c:v", "libx264", "-preset", "ultrafast", "-g", "15", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart",
      h264Mp4,
    ]);
    await runCapture(ffmpeg, [
      "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=2",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
      "-c:v", "libx264", "-preset", "ultrafast", "-g", "15", "-pix_fmt", "yuv420p",
      "-c:a", "pcm_s16le",
      pcmMov,
    ]);
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("parses start offsets safely", () => {
    expect(parseFmp4Start(undefined)).toBe(0);
    expect(parseFmp4Start("")).toBe(0);
    expect(parseFmp4Start("-5")).toBe(0);
    expect(parseFmp4Start("NaN")).toBe(0);
    expect(parseFmp4Start("Infinity")).toBe(0);
    expect(parseFmp4Start("12.5")).toBe(12.5);
  });

  it("builds copy-only args for H.264/HEVC+AAC and transcodes non-AAC audio", () => {
    const aac = fmp4StreamArgs("/tmp/a.mp4", { start: 5.25, videoCodec: "h264", audioCodec: "aac" });
    expect(aac).toContain("-ss");
    expect(aac).toContain("5.250000");
    expect(aac).toContain("-copyts");
    expect(aac).toContain("-start_at_zero");
    expect(aac).toContain("-c:v");
    expect(aac).toContain("-c:a");
    expect(aac[aac.indexOf("-c:a") + 1]).toBe("copy");
    expect(aac).not.toContain("-tag:v");

    const hevcPcm = fmp4StreamArgs("/tmp/b.mov", { start: 0, videoCodec: "hevc", audioCodec: "pcm_s16le" });
    expect(hevcPcm).toContain("-ss");
    expect(hevcPcm[hevcPcm.indexOf("-ss") + 1]).toBe("0.000000");
    expect(hevcPcm).toContain("-tag:v");
    expect(hevcPcm[hevcPcm.indexOf("-tag:v") + 1]).toBe("hvc1");
    expect(hevcPcm[hevcPcm.indexOf("-c:a") + 1]).toBe("aac");
  });

  it("streams valid fragmented MP4 preserving seek timestamps from mid-file", async () => {
    const req = new Request("http://127.0.0.1/api/renders/r1/file?fmp4=1&start=2.2");
    const res = await serveFmp4Stream(req, h264Mp4, { start: 2.2, videoCodec: "h264", audioCodec: "aac" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("video/mp4");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(bytes.byteLength).toBeGreaterThan(2048);

    const out = join(dir, "out-mid.mp4");
    writeFileSync(out, bytes);
    const { stdout } = await runCapture(resolveFfprobe(), [
      "-v", "error", "-show_entries", "stream=codec_type,codec_name,start_time", "-of", "json", out,
    ]);
    const streams = (JSON.parse(stdout) as { streams: Array<{ codec_type: string; codec_name: string; start_time: string }> }).streams;
    const video = streams.find(s => s.codec_type === "video");
    const audio = streams.find(s => s.codec_type === "audio");
    expect(video?.codec_name).toBe("h264");
    expect(audio?.codec_name).toBe("aac");
    expect(Number(video?.start_time)).toBeGreaterThanOrEqual(1.5);
    expect(Number(video?.start_time)).toBeLessThanOrEqual(2.25);
    expect(Math.abs(Number(video?.start_time) - Number(audio?.start_time))).toBeLessThan(0.1);
  });

  it("remuxes PCM camera MOV into MSE-compatible H.264+AAC fMP4 with sandbox headers", async () => {
    const req = new Request("http://127.0.0.1/api/media/m1/file?fmp4=1&start=0");
    const res = await serveFmp4Stream(req, pcmMov, {
      start: 0, videoCodec: "h264", audioCodec: "pcm_s16le", untrustedOriginal: true,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const bytes = new Uint8Array(await res.arrayBuffer());
    const out = join(dir, "out-pcm.mp4");
    writeFileSync(out, bytes);
    const { stdout } = await runCapture(resolveFfprobe(), [
      "-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "json", out,
    ]);
    const streams = (JSON.parse(stdout) as { streams: Array<{ codec_type: string; codec_name: string }> }).streams;
    expect(streams.find(s => s.codec_type === "video")?.codec_name).toBe("h264");
    expect(streams.find(s => s.codec_type === "audio")?.codec_name).toBe("aac");
  });

  it("rejects unsupported video codecs, corrupt inputs, missing files, and aborted requests cleanly", async () => {
    const vp9 = await serveFmp4Stream(new Request("http://127.0.0.1/x?fmp4=1"), h264Mp4, { videoCodec: "vp9" });
    expect(vp9.status).toBe(415);

    const corrupt = await serveFmp4Stream(new Request("http://127.0.0.1/x?fmp4=1"), invalidFile);
    expect(corrupt.status).toBe(415);

    await expect(serveFmp4Stream(new Request("http://127.0.0.1/x?fmp4=1"), join(dir, "missing.mp4"))).rejects.toBeInstanceOf(HttpError);

    const ac = new AbortController();
    ac.abort();
    const aborted = await serveFmp4Stream(new Request("http://127.0.0.1/x?fmp4=1", { signal: ac.signal }), h264Mp4);
    expect(aborted.status).toBe(499);
  });

  it("cancelling mid-stream stops cleanly without hanging", async () => {
    const req = new Request("http://127.0.0.1/api/renders/r1/file?fmp4=1&start=0");
    const res = await serveFmp4Stream(req, h264Mp4, { start: 0, videoCodec: "h264", audioCodec: "aac" });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value!.byteLength).toBeGreaterThan(0);
    await reader.cancel();
  });
});
