// On Apple Silicon, exercise the real worker with delayed or lost hardware callbacks.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const scratch = mkdtempSync(join(tmpdir(), "scarlet-encoder-"));
try {
  const test = join(scratch, "HardwareEncoder.test");
  const source = fileURLToPath(new URL("./HardwareEncoder.test.mm", import.meta.url));
  execFileSync("xcrun", ["clang++", "-std=c++17", "-fobjc-arc", "-Wno-deprecated-declarations",
    "-mmacosx-version-min=13.0", source, "-o", test,
    ...["Foundation", "AVFoundation", "CoreVideo", "CoreMedia", "CoreGraphics", "ImageIO", "Metal", "VideoToolbox"]
      .flatMap(name => ["-framework", name])], { stdio: "inherit" });
  const ff = process.env.SCARLET_FFMPEG ?? "ffmpeg";
  const path = join(scratch, "frames.mp4");
  execFileSync(ff, ["-v", "error", "-f", "lavfi", "-i", "nullsrc=s=320x180:r=30,geq=lum=40+20*N:cb=128:cr=128",
    "-frames:v", "6", "-c:v", "libx264", "-threads", "1", "-bf", "0", path]);
  const frames = Array.from({ length: 6 }, (_, step) => [{ path, time: 0, seek: true, step,
    x: 0, y: 0, w: 320, h: 180, sx: 0, sy: 0, sw: 1, sh: 1, opacity: 1 }]);
  const input = JSON.stringify({ width: 320, height: 180, format: "bgra", packing: "nv12", frames,
    avc: { scale: 15360, ticks: 512, interval: 15, quality: .55, boundaries: [3] } }) + "\n";
  const run = mode => execFileSync(test, { input, env: { ...process.env, CALLBACK_TEST: mode }, stdio: "pipe" });
  const output = run("swap");
  assert.equal(output.readUInt32LE(output.length - 4), 0xffffffff, "The reordered encoder did not drain");
  let at = 0;
  const packets = frames.map(() => {
    const size = output.readUInt32LE(at);
    at += 4 + size;
    return output.subarray(at - size, at);
  });
  assert.equal(at, output.length - 4);
  for (const start of [0, 3]) {
    const pixels = execFileSync(ff, ["-v", "error", "-xerror", "-f", "h264", "-i", "-", "-vf", "scale=1:1:flags=area",
      "-pix_fmt", "yuv444p", "-f", "rawvideo", "-"], { input: Buffer.concat(packets.slice(start, start + 3)) });
    assert.equal(pixels.length, 9);
    for (let i = 0; i < 3; i++) assert(Math.abs(pixels[3 * i] - (40 + 20 * (i + start))) <= 2);
  }
  for (const mode of ["missing", "duplicate", "mistimed"]) {
    const failed = run(mode);
    assert.equal(failed.readUInt32LE(failed.length - 4), 0, "Expected rejection for " + mode);
  }
  console.log("Reordered AVC pictures decoded correctly. Missing, duplicate and mistimed samples were rejected.");
} finally {
  rmSync(scratch, { force: true, recursive: true });
}
