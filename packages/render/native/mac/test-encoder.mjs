// On Apple Silicon, exercise the real worker with delayed or lost hardware callbacks.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
  const request = more => JSON.stringify({ width: 320, height: 180, format: "bgra", packing: "nv12", frames,
    avc: { scale: 15360, ticks: 512, interval: 15, quality: .55, ...more } }) + "\n";
  const input = request({ boundaries: [3] });
  const still = JSON.stringify({ width: 320, height: 180, format: "jpeg", frames: [frames[2]] }) + "\n";
  const run = mode => execFileSync(test, { input, env: { ...process.env, CALLBACK_TEST: mode }, stdio: "pipe" });
  /** One movie's packets, and where the next one starts. */
  const movie = (output, at = 0) => {
    const packets = frames.map(() => {
      const size = output.readUInt32LE(at);
      at += 4 + size;
      return output.subarray(at - size, at);
    });
    assert.equal(output.readUInt32LE(at), 0xffffffff, "The encoder did not drain");
    return { packets, end: at + 4 };
  };
  /** A part must play by itself, with the right pictures. */
  const plays = (packets, start) => {
    const pixels = execFileSync(ff, ["-v", "error", "-xerror", "-f", "h264", "-i", "-", "-vf", "scale=1:1:flags=area",
      "-pix_fmt", "yuv444p", "-f", "rawvideo", "-"], { input: Buffer.concat(packets) });
    assert.equal(pixels.length, 3 * packets.length);
    for (let i = 0; i < packets.length; i++) assert(Math.abs(pixels[3 * i] - (40 + 20 * (i + start))) <= 2);
  };
  const output = run("swap"), { packets, end } = movie(output);
  assert.equal(end, output.length);
  for (const start of [0, 3]) plays(packets.slice(start, start + 3), start);
  // The next movies of the same kind go on in the open session, each from an independent picture of its own.
  const several = (mode, sessions, ...movies) => {
    const { stdout, stderr } = spawnSync(test, { input: movies.join(""), env: { ...process.env, CALLBACK_TEST: mode } });
    let next = 0;
    for (const text of movies) {
      if (text === still) {
        next += 4 + stdout.readUInt32LE(next);
        continue;
      }
      const { packets, end } = movie(stdout, next);
      plays(packets, 0);
      if (text === input) plays(packets.slice(3), 3);
      next = end;
    }
    assert.equal(next, stdout.length);
    assert.match(String(stderr), new RegExp(`^sessions ${sessions}$`, "m"), "Expected another number of sessions");
  };
  several("plain", 3, request(), request(), input, request({ quality: .76 }), request());
  // A single picture lets it go: a worker that is lent to a paused player holds no encoder.
  several("plain", 2, request(), still, still, request());
  // One that dies while it waits is replaced.
  several("dying", 3, request(), input, request());
  for (const mode of ["missing", "duplicate", "mistimed"]) {
    const failed = run(mode);
    assert.equal(failed.readUInt32LE(failed.length - 4), 0, "Expected rejection for " + mode);
  }
  console.log("Reordered AVC pictures decoded correctly. Missing, duplicate and mistimed samples were rejected. One session served several movies.");
} finally {
  rmSync(scratch, { force: true, recursive: true });
}
