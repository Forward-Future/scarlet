// Compare decoded pixels outside the timed render. Both inputs are JPEG, normalized to full-range
// 4:4:4 so chroma and luma each count equally. Neither codec gets an extra JPEG generation.
import assert from "node:assert/strict";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FFMPEG_BASE_ARGS, resolveFfmpeg, runCapture } from "../dist/exec.js";

export function verifyJpeg(jpeg, width, height) {
  assert.equal(jpeg.readUInt16BE(0), 0xffd8, "Missing JPEG start");
  assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9, "Missing JPEG end");
  // Skip APP, quantization, and Huffman tables by their lengths until the start-of-frame header.
  for (let offset = 2; offset + 8 < jpeg.length;) {
    assert.equal(jpeg[offset++], 0xff, "Invalid JPEG marker");
    while (jpeg[offset] === 0xff) offset++;
    const marker = jpeg[offset++];
    if (marker >= 0xc0 && marker <= 0xc3) {
      assert.equal(jpeg.readUInt16BE(offset + 3), height, "Unexpected JPEG height");
      assert.equal(jpeg.readUInt16BE(offset + 5), width, "Unexpected JPEG width");
      return;
    }
    const length = jpeg.readUInt16BE(offset);
    assert(length >= 2 && marker !== 0xda, "Invalid JPEG header");
    offset += length;
  }
  assert.fail("Missing JPEG dimensions");
}

// Within a burst, ask whether the previous or next reference is closer than the requested frame.
// Tiny differences on a static picture are inconclusive. This is a diagnostic, not a sync guarantee.
function temporal(thumbs, i, count) {
  const n = 160 * 90;
  const error = j => {
    let sum = 0;
    for (let x = 0; x < n; x++) sum += Math.abs(thumbs[(2 * i + 1) * n + x] - thumbs[2 * j * n + x]);
    return sum / n;
  };
  const same = error(i);
  const before = i > 0 ? error(i - 1) : Infinity;
  const after = i + 1 < count ? error(i + 1) : Infinity;
  const other = Math.min(before, after);
  // Report the underlying mean absolute errors as well as the conservative alert.
  return { same, before: i ? before : null, after: i + 1 < count ? after : null,
    offset: other + 0.25 < same && other < 0.9 * same ? (before < after ? -1 : 1) : 0 };
}

// Each pair is 28,800 bytes. Read a bounded window plus a neighbor on
// either side so even an hour of 4K60 can be checked in a single pass.
export async function checkTiming(gray, frames, signal) {
  const stride = 2 * 160 * 90, batch = 256;
  const file = await open(gray, "r");
  try {
    assert.equal((await file.stat()).size, stride * frames.length, "Wrong number of decoded comparison frames");
    const buffer = Buffer.allocUnsafe(stride * (batch + 2));
    for (let start = 0; start < frames.length; start += batch) {
      signal?.throwIfAborted();
      const end = Math.min(start + batch, frames.length);
      const first = Math.max(0, start - 1), last = Math.min(frames.length, end + 1);
      const length = stride * (last - first);
      for (let n = 0; n < length;) {
        const { bytesRead } = await file.read(buffer, n, length - n, stride * first + n);
        assert(bytesRead, "Truncated comparison frames");
        n += bytesRead;
      }
      for (let i = start; i < end; ++i) {
        if (frames.length > 1) frames[i].temporal = temporal(buffer, i - first, last - first);
      }
    }
  } finally { await file.close(); }
}

export async function compareJpegs(dir, reference, native, signal) {
  assert.equal(reference.length, native.length);
  const a = join(dir, "reference.mjpg"), b = join(dir, "native.mjpg");
  await Promise.all([writeFile(a, Buffer.concat(reference)), writeFile(b, Buffer.concat(native))]);
  return compareDecoded(dir, a, b, reference.length, signal, true);
}

// Compare decoded picture n to picture n. Movie timestamps are separately checked at native precision.
// Equal synthetic PTS here prevent FFmpeg's synchronization filters from silently repeating a frame.
export async function compareDecoded(dir, a, b, count, signal, jpeg = false) {
  const gray = join(dir, "timing.gray");
  const normalize = "settb=1/25,setpts=N,format=" + (jpeg ? "yuvj444p" : "yuv420p");
  const filters = [
    "[0:v]" + normalize + ",split=3[rp][rs][rt]", "[1:v]" + normalize + ",split=3[np][ns][nt]",
    "[rp][np]psnr=stats_file=-[p]", "[rs][ns]ssim=stats_file=-[s]",
    "[rt]scale=160:90,format=gray[r]", "[nt]scale=160:90,format=gray[n]", "[r][n]vstack[v]",
  ];
  const { stdout } = await runCapture(resolveFfmpeg(), [...FFMPEG_BASE_ARGS, "-y",
    ...[a, b].flatMap(file => ["-f", jpeg ? "mjpeg" : "mov", "-protocol_whitelist", "file", "-i", file]),
    "-filter_complex", filters.join(";"), "-map", "[p]", "-map", "[s]", "-f", "null", "-",
    "-map", "[v]", "-fps_mode", "passthrough", "-c:v", "rawvideo", "-pix_fmt", "gray", "-f", "rawvideo", gray], { signal });
  const frames = Array.from({ length: count }, () => ({}));
  for (const line of stdout.toString().trim().split(/\r?\n/)) {
    const stats = Object.fromEntries(line.trim().split(/\s+/).map(field => field.split(":")));
    const frame = frames[Number(stats.n) - 1];
    assert(frame, "Unexpected quality sample");
    const score = value => {
      if (value === "inf") return "inf"; // JSON has no numeric infinity.
      assert(Number.isFinite(Number(value)), "Invalid quality metric");
      return Number(value);
    };
    if (stats.psnr_avg) frame.psnr = [stats.psnr_avg, stats.psnr_y, stats.psnr_u, stats.psnr_v].map(score);
    else frame.ssim = [stats.All, stats.Y, stats.U, stats.V].map(score);
  }
  for (const frame of frames) assert(frame.psnr && frame.ssim, "Missing quality sample");
  await checkTiming(gray, frames, signal);
  return frames;
}
