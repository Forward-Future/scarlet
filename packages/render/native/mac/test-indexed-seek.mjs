import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const scratch = mkdtempSync(join(tmpdir(), "scarlet-indexed-seek-"));
try {
  const test = join(scratch, "IndexedSeek.test");
  const source = fileURLToPath(new URL("./IndexedSeek.test.mm", import.meta.url));
  execFileSync("xcrun", ["clang++", "-std=c++17", "-fobjc-arc", "-Wno-deprecated-declarations",
    "-mmacosx-version-min=13.0", source, "-o", test,
    ...["Foundation", "AVFoundation", "CoreVideo", "CoreMedia", "CoreGraphics", "ImageIO", "Metal", "VideoToolbox"]
      .flatMap(name => ["-framework", name])], { stdio: "inherit" });
  const files = [0, 1].map(offset => {
    const file = join(scratch, "fixture-" + offset + ".mp4");
    execFileSync(process.env.SCARLET_FFMPEG ?? "ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x96:r=30000/1001", "-frames:v", "84", "-an",
      "-vf", "settb=1/1000,setpts=PTS+" + offset, "-fps_mode", "passthrough", "-enc_time_base", "1/1000",
      "-threads", "1", "-c:v", "libx264", "-preset", "ultrafast", "-g", "12", "-bf", "0",
      "-video_track_timescale", "90000", "-movie_timescale", "1000", file,
    ], { stdio: "inherit" });
    return file;
  });
  // The pictures of a camera file are stored out of order, and its clock starts before the first one. The clock of the
  // last recording ticks once a picture.
  files.push(join(scratch, "reordered.mp4"), join(scratch, "fixture-coarse.mp4"));
  [["veryfast", "-g", "12", "-keyint_min", "12", "-sc_threshold", "0", "-bf", "3"], ["ultrafast", "-g", "12", "-bf", "0", "-video_track_timescale", "30"]].forEach((options, i) =>
    execFileSync(process.env.SCARLET_FFMPEG ?? "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x96:r=30", "-frames:v", "84", "-an",
      "-threads", "1", "-c:v", "libx264", "-preset", ...options, files[2 + i]], { stdio: "inherit" }));
  const images = Array.from({ length: 10 }, (_, i) => join(scratch, "image-" + i + ".png"));
  images.forEach((file, i) => execFileSync(process.env.SCARLET_FFMPEG ?? "ffmpeg",
    ["-v", "error", "-f", "lavfi", "-i", `color=c=0x${(20 + i * 20).toString(16)}4060@0.5:s=64x64,format=rgba`, "-frames:v", "1", file], { stdio: "inherit" }));
  execFileSync(test, [...files, ...images], { stdio: "inherit" });
} finally {
  rmSync(scratch, { force: true, recursive: true });
}
