// node packages/render/native/windows/build.mjs [output.exe]
// Uses the Visual Studio C++ workload and Windows SDK. No external runtime is bundled.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function compilerEnvironment() {
  if (process.env.VCToolsInstallDir && process.env.VSCMD_ARG_TGT_ARCH === "x64") return process.env;
  const installer = join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
    "Microsoft Visual Studio", "Installer", "vswhere.exe");
  const root = execFileSync(installer, ["-latest", "-products", "*", "-requires",
    "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath", "-utf8"],
    { encoding: "utf8" }).trim();
  if (!root) throw new Error("Install the Visual Studio Desktop development with C++ workload and Windows SDK.");
  const script = join(root, "Common7", "Tools", "VsDevCmd.bat");
  const output = execFileSync("cmd.exe", ["/u", "/d", "/s", "/c",
    `call "${script}" -no_logo -arch=x64 >nul && set`], { encoding: "utf16le", windowsVerbatimArguments: true });
  return Object.fromEntries(output.split(/\r?\n/).filter(line => line.indexOf("=") > 0)
    .map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
}

const root = dirname(fileURLToPath(import.meta.url));
const output = resolve(process.argv[2] ?? join(root, "dist", "scarlet-frames.exe"));
mkdirSync(dirname(output), { recursive: true });
const env = compilerEnvironment();
const scratch = mkdtempSync(join(tmpdir(), "scarlet-d3d-build-"));
const compile = (name, exe, libraries = []) => {
  execFileSync("cl.exe", ["/nologo", "/std:c++17", "/O2", "/EHsc", "/MT", "/W4", "/utf-8",
    join(root, name + ".cpp"), "/Fo" + join(scratch, name + ".obj"), "/Fe" + exe,
    "/link", "/INCREMENTAL:NO", ...libraries], { env, cwd: dirname(output), stdio: "inherit" });
};
try {
  const test = join(scratch, "cursor.test.exe");
  compile("cursor.test", test);
  execFileSync(test, [], { stdio: "inherit" });
  compile("Frames", output, ["runtimeobject.lib", "d3d11.lib", "d3dcompiler.lib", "dxgi.lib", "mfplat.lib",
    "mfreadwrite.lib", "mfuuid.lib", "windowscodecs.lib", "ole32.lib", "oleaut32.lib", "uuid.lib"]);
  console.log(output);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
