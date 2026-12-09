import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const output = resolve(process.argv[2] ?? join(root, "dist", "scarlet-frames"));
const arch = process.argv[3] ?? "arm64";
if (arch !== "arm64" && arch !== "x86_64") throw new Error("Unsupported Apple architecture");
mkdirSync(dirname(output), { recursive: true });
execFileSync("xcrun", [
  "clang++", "-std=c++17", "-fobjc-arc", "-Wno-deprecated-declarations", "-O3", "-arch", arch,
  "-mmacosx-version-min=13.0", join(root, "Frames.mm"), "-o", output,
  ...["Foundation", "AVFoundation", "CoreVideo", "CoreMedia", "CoreGraphics", "ImageIO", "Metal", "VideoToolbox"]
    .flatMap(name => ["-framework", name]),
], { stdio: "inherit" });
console.log(output);
