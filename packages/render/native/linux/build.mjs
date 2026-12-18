// node packages/render/native/linux/build.mjs [output] [--kernels]
// Needs only g++. The drawing code for NVIDIA's GPUs is already compiled in kernels.bin, because the
// toolkit that makes it is large. With --kernels, make that file again after changing kernels.cu.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2), again = args.includes("--kernels");
const output = resolve(args.find(arg => !arg.startsWith("--")) ?? join(root, "dist", "scarlet-frames"));
const kernels = join(root, "kernels.bin"), stamp = join(root, "kernels.sha256");
const text = file => readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n"); // Git may have changed the line ends.
const source = createHash("sha256").update(text("kernels.cu")).update(text("layer.hpp")).digest("hex");
const run = (tool, options) => execFileSync(tool, options, { stdio: "inherit" });

if (again) {
  // Machine code for the four generations with a video encoder, and portable code for later ones.
  run(process.env.NVCC ?? "nvcc", ["-fatbin", "-O3", "-std=c++17", "--use_fast_math", "-Xfatbin=-compress-all",
    ...["75", "80", "120"].map(version => `-gencode=arch=compute_${version},code=sm_${version}`),
    "-gencode=arch=compute_75,code=compute_75", join(root, "kernels.cu"), "-o", kernels]);
  writeFileSync(stamp, source + "\n");
} else if (readFileSync(stamp, "utf8").trim() !== source) throw new Error("kernels.cu changed. Run build.mjs --kernels where NVIDIA's CUDA toolkit is installed.");

mkdirSync(dirname(output), { recursive: true });
const scratch = mkdtempSync(join(tmpdir(), "scarlet-cuda-build-"));
const compile = (from, to) => run(process.env.CXX ?? "g++", ["-std=c++17", "-O3", "-Wall", "-Wextra", "-pthread", ...from, "-o", to]);
try {
  const test = join(scratch, "shared.test");
  compile([join(root, "..", "shared", "shared.test.cpp")], test);
  run(test, []);
  const embedded = join(scratch, "kernels.s");
  writeFileSync(embedded, `.section .rodata\n.balign 64\n.global scarletKernels\nscarletKernels:\n.incbin "${kernels}"\n.section .note.GNU-stack,"",%progbits\n`);
  // Carry the C++ library along, so an older system than this one can run the result.
  compile([join(root, "Frames.cpp"), embedded, "-static-libstdc++", "-static-libgcc", "-ldl", "-s"], output);
  console.log(output);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
