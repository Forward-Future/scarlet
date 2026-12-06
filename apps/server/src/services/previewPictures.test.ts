import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { extractFrame, makeProxy, probeMedia, probeToAssetFields, resolveFfmpeg, runCapture } from "@scarlet/render";
import { previewIdentity, previewPictures, previewSound, sourceCheckpointDir } from "./previewPictures.js";

it("uses aligned stereo sound from a seekable screen preview and rejects a copy without sound", async () => {
  const root = await mkdtemp(join(tmpdir(), "scarlet-preview-sound-"));
  try {
    const media = join(root, "media"), proxies = join(root, "proxies");
    await mkdir(media);
    await mkdir(proxies);
    const file = join(media, "screen.mkv");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=96x54:r=24:d=3",
      "-f", "lavfi", "-i", "sine=duration=3:sample_rate=48000", "-c:v", "libx264", "-ac", "2", "-c:a", "pcm_s16le", file]);
    const asset = { id: "camera", path: "screen.mkv", name: "Screen", kind: "video" as const, ...probeToAssetFields(await probeMedia(file)) };
    const { local } = await previewIdentity(media, asset);
    const proxy = join(proxies, `cached-${local}.mp4`);
    const resolve = previewSound(media);
    expect(await resolve(asset)).toBeUndefined();
    await makeProxy(file, proxy, { height: 54 });
    const copy = await resolve(asset);
    expect(copy?.path).toBe(proxy);
    expect(copy?.hash).toBeTruthy();
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-i", file, "-an", "-c:v", "copy", proxy]);
    expect(await resolve(asset)).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);

it("uses complete, frame-aligned source checkpoints before the full proxy is available", async () => {
  const root = await mkdtemp(join(tmpdir(), "scarlet-early-proxy-"));
  try {
    const media = join(root, "media"), proxies = join(root, "proxies");
    await mkdir(media);
    const file = join(media, "input.mp4"), fps = 30000 / 1001;
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i",
      "nullsrc=s=96x54:r=30000/1001:d=63,geq=lum='16+mod(N*37,210)':cb=128:cr=128",
      "-f", "lavfi", "-i", "sine=duration=63:sample_rate=48000", "-c:v", "libx264", "-threads", "1", "-crf", "0", "-c:a", "aac", file]);
    const m = await probeMedia(file);
    const asset = { id: "camera", path: "input.mp4", name: "Input", kind: "video" as const, ...probeToAssetFields(m), previewClock: m.previewClock };
    const { local } = await previewIdentity(media, asset);
    const dir = sourceCheckpointDir(proxies, local, ""), second = join(dir, "libx264-54", "1.mp4");
    const cancel = new AbortController(), output = join(root, "full.mp4");
    await expect(makeProxy(file, output, { checkpointDir: dir, height: 54, signal: cancel.signal,
      onProgress() { if (existsSync(second)) cancel.abort(); } })).rejects.toThrow();
    expect(existsSync(output)).toBe(false);
    const resolve = previewPictures(media);
    const at = 31.7, part = await resolve(asset, at, at + 1 / fps, 54);
    expect(part?.file).toBe(second);
    const boundary = Math.round(30 * fps) / fps;
    expect(part?.start).toBeCloseTo(boundary, 8);
    const luma = async (path: string, time: number) => (await runCapture(resolveFfmpeg(), ["-v", "error", "-ss", String(time), "-i", path,
      "-frames:v", "1", "-vf", "scale=1:1", "-pix_fmt", "gray", "-an", "-f", "rawvideo", "-"])).stdout[0]!;
    expect(Math.abs(await luma(file, at) - await luma(second, at - part!.start))).toBeLessThan(4);
    expect(await resolve(asset, boundary - .2, boundary + .2, 54)).toBeUndefined();
    expect(await resolve(asset, at, at + 1, 55)).toBeUndefined();
    await writeFile(join(dir, "libx264-54", "2.mp4.uuid.part.mp4"), "unpublished");
    expect(await resolve(asset, 61, 62, 54)).toBeUndefined();
    await utimes(file, new Date(), new Date(Date.now() + 1000));
    expect(await resolve(asset, at, at + 1, 54)).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("uses a complete passthrough preview copy for recordings whose frame rate drifts slightly", async () => {
  const root = await mkdtemp(join(tmpdir(), "scarlet-vfr-proxy-"));
  try {
    const media = join(root, "media"), proxies = join(root, "proxies");
    await mkdir(media);
    await mkdir(proxies);
    const file = join(media, "drifting.mp4");
    // Drop two frames so avg_frame_rate differs from r_frame_rate (no steady previewClock), as OBS and phone captures do.
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i",
      "nullsrc=s=96x54:r=30000/1001:d=6,geq=lum='16+mod(N*37,210)':cb=128:cr=128",
      "-f", "lavfi", "-i", "sine=duration=6:sample_rate=48000",
      "-vf", "select='not(between(n\\,40\\,41))'", "-fps_mode", "passthrough",
      "-c:v", "libx264", "-threads", "1", "-crf", "0", "-c:a", "aac", file]);
    const m = await probeMedia(file);
    expect(m.previewClock).toBeUndefined();
    const asset = { id: "camera", path: "drifting.mp4", name: "Drifting", kind: "video" as const, ...probeToAssetFields(m), previewClock: m.previewClock };
    const { local } = await previewIdentity(media, asset);
    const proxy = join(proxies, `cached-${local}.mp4`);
    await makeProxy(file, proxy, { height: 54 });

    const resolve = previewPictures(media);
    const hit = await resolve(asset, 0.5, 5.5, 54);
    expect(hit).toEqual({ file: proxy, start: 0 });
    expect(await previewPictures(media, {})(asset, 2.5, 2.6, 54)).toEqual({ file: proxy, start: 0 });
    // Still rejects when more resolution is asked for than the copy holds.
    expect(await resolve(asset, 0.5, 5.5, 55)).toBeUndefined();

    // Frames decoded from the proxy with indexed MP4 reads match the original before and after the dropped frames.
    const luma = async (buf: Buffer) => (await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "mjpeg", "-i", "pipe:0",
      "-vf", "scale=1:1", "-pix_fmt", "gray", "-f", "rawvideo", "-"], { stdin: buf })).stdout[0]!;
    for (const t of [0.5, 1.0, 2.5, 4.2, 5.3]) {
      const [orig, copy] = await Promise.all([
        extractFrame(file, t, { width: 96, fps: asset.fps }),
        extractFrame(proxy, t - hit!.start, { width: 96, indexedMp4: true, fps: asset.fps }),
      ]);
      expect(Math.abs(await luma(orig) - await luma(copy))).toBeLessThan(6);
    }

    // A truncated copy under the same key is rejected.
    await makeProxy(file, proxy, { height: 54, range: { start: 0, end: 3 } });
    expect(await resolve(asset, 0.5, 2.5, 54)).toBeUndefined();

    // And a source file change invalidates the identity.
    await makeProxy(file, proxy, { height: 54 });
    expect(await resolve(asset, 0.5, 5.5, 54)).toEqual({ file: proxy, start: 0 });
    await utimes(file, new Date(), new Date(Date.now() + 1000));
    expect(await resolve(asset, 0.5, 5.5, 54)).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("uses a lightweight ProRes 4444 .mov preview copy for transparent moving graphics and preserves alpha", async () => {
  const root = await mkdtemp(join(tmpdir(), "scarlet-alpha-graphic-proxy-"));
  try {
    const media = join(root, "media"), proxies = join(root, "proxies");
    await mkdir(media);
    await mkdir(proxies);
    const file = join(media, "card.mov");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i",
      "color=c=black@0.0:s=960x540:r=30:d=1,format=rgba,drawbox=x=100:y=100:w=200:h=160:color=red@0.8:t=fill",
      "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", "-alpha_bits", "16",
      "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", file]);
    const m = await probeMedia(file);
    expect(m.hasAlpha).toBe(true);
    const asset = { id: "card", path: "card.mov", name: "Card", kind: "graphic" as const, ...probeToAssetFields(m), previewClock: m.previewClock };
    const { local } = await previewIdentity(media, asset);
    const proxy = join(proxies, `cached-${local}-360.mov`);
    const res = await makeProxy(file, proxy, { height: 360, preserveAlpha: true });
    expect(res.encoder).toBe("prores_ks");
    const proxyProbe = await probeMedia(proxy);
    expect(proxyProbe.hasAlpha).toBe(true);
    expect(proxyProbe.height).toBe(360);
    expect(proxyProbe.width).toBe(640);

    const resolve = previewPictures(media);
    expect(await resolve(asset, 0.2, 0.8, 360)).toEqual({ file: proxy, start: 0 });
    expect(await previewPictures(media, {})(asset, 0.2, 0.8, 360)).toEqual({ file: proxy, start: 0 });
    expect(await resolve(asset, 0.2, 0.8, 361)).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);
