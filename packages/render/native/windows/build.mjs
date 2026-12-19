// node packages/render/native/windows/build.mjs [output.exe] [--arch x64 | arm64]
// Uses the Visual Studio C++ workload and Windows SDK. No external runtime is bundled.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values: { arch }, positionals } = parseArgs({ allowPositionals: true,
  options: { arch: { type: "string", default: process.arch } } });
if (arch !== "x64" && arch !== "arm64") throw new Error("The Windows renderer is built for x64 or arm64.");

function compilerEnvironment() {
  if (process.env.VCToolsInstallDir && process.env.VSCMD_ARG_TGT_ARCH === arch) return process.env;
  const installer = join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
    "Microsoft Visual Studio", "Installer", "vswhere.exe");
  const root = execFileSync(installer, ["-latest", "-products", "*", "-requires",
    "Microsoft.VisualStudio.Component.VC.Tools." + (arch === "arm64" ? "ARM64" : "x86.x64"), "-property", "installationPath", "-utf8"],
    { encoding: "utf8" }).trim();
  if (!root) throw new Error("Install the Visual Studio Desktop development with C++ workload" + (arch === "arm64" ? ", its ARM64 build tools" : "") + " and Windows SDK.");
  const script = join(root, "Common7", "Tools", "VsDevCmd.bat");
  const output = execFileSync("cmd.exe", ["/u", "/d", "/s", "/c",
    `call "${script}" -no_logo -arch=${arch} -host_arch=amd64 >nul && set`], { encoding: "utf16le", windowsVerbatimArguments: true });
  return Object.fromEntries(output.split(/\r?\n/).filter(line => line.indexOf("=") > 0)
    .map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
}

const root = dirname(fileURLToPath(import.meta.url));
const output = resolve(positionals[0] ?? join(root, "dist", "scarlet-frames.exe"));
mkdirSync(dirname(output), { recursive: true });
const env = compilerEnvironment();
const scratch = mkdtempSync(join(tmpdir(), "scarlet-d3d-build-"));
const run = (tool, args) => execFileSync(tool, args, { env, cwd: scratch, stdio: ["ignore", "ignore", "inherit"] });
const compile = (source, exe, libraries = []) => execFileSync("cl.exe", ["/nologo", "/std:c++17", "/O2", "/EHsc", "/MT", "/W4", "/wd4324", "/utf-8",
  "/I" + scratch, source, "/Fo" + join(scratch, "object.obj"), "/Fe" + exe, "/link", "/INCREMENTAL:NO", ...libraries],
  { env, cwd: scratch, stdio: "inherit" });
try {
  const test = join(scratch, "shared.test.exe");
  compile(join(root, "..", "shared", "shared.test.cpp"), test);
  if (arch === "arm64" && process.arch !== "arm64") console.log("The shared checks need an ARM computer to run.");
  else execFileSync(test, [], { stdio: "inherit" });
  // Compiled here once, so a worker starts without compiling anything.
  const shaders = { vs_5_0: ["vertexMain", "wholeMain"], cs_5_0: ["softRows", "softColumns", "softBlocks"],
    ps_5_0: ["lumaMain", "chromaMain", "lumaCopy", "chromaCopy", "lumaBlend", "chromaBlend", "colorMain", "colorBlend", "wholeFirst", "wholeChroma", "softFirst", "softChroma"] };
  for (const [kind, names] of Object.entries(shaders)) for (const name of names) run("fxc.exe", ["/nologo", "/O3", "/T", kind, "/E", name, "/Vn", name,
    "/Fh", join(scratch, name + ".h"), join(root, "shaders.hlsl")]);
  writeFileSync(join(scratch, "shaders.h"), Object.values(shaders).flat().map(name => `#include "${name}.h"\n`).join(""));
  compile(join(root, "Frames.cpp"), output, ["runtimeobject.lib", "d3d11.lib", "dxgi.lib", "mfplat.lib", "mfuuid.lib",
    "windowscodecs.lib", "winmm.lib", "ole32.lib", "oleaut32.lib", "uuid.lib"]);
  console.log(output);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
