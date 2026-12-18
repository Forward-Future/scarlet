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
  const coarse = join(scratch, "fixture-coarse.mp4");
  execFileSync(process.env.SCARLET_FFMPEG ?? "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x96:r=30", "-frames:v", "84", "-an",
    "-threads", "1", "-c:v", "libx264", "-preset", "ultrafast", "-g", "12", "-bf", "0", "-video_track_timescale", "30", coarse], { stdio: "inherit" });
  execFileSync(test, [...files, coarse], { stdio: "inherit" });
} finally {
  rmSync(scratch, { force: true, recursive: true });
}
