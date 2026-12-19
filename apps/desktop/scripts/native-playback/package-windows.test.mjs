import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const beside = name => fileURLToPath(new URL(name, import.meta.url));

// The real packager, except that it skips the renderer and engine bundles and the hashes. The shell isn't built from those.
const pack = `
import importlib.util, sys, types, zipfile
script, folder = sys.argv[1:]
spec = importlib.util.spec_from_file_location("packager", script)
packager = importlib.util.module_from_spec(spec)
spec.loader.exec_module(packager)
packager.run = lambda *args, **options: types.SimpleNamespace(stdout="")
packager.digest = str
sys.argv = [script, "--baseline-web", folder, "--baseline-engine-root", folder, "--output", folder + "/package.zip"]
packager.main()
zipfile.ZipFile(folder + "/package.zip").extractall(folder + "/package")
`;

test("the Windows package holds every file the shell bundles or embeds", t => {
  const folder = mkdtempSync(join(tmpdir(), "scarlet-windows-package-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  execFileSync("python3", ["-B", "-c", pack, beside("package-windows.py"), folder], { stdio: ["ignore", "ignore", "inherit"] });

  // Laid out as windows-suite.py does before it runs cargo.
  const shell = join(folder, "build/apps/desktop/src-tauri");
  cpSync(join(folder, "package/payload/native"), shell, { recursive: true });
  cpSync(join(folder, "package/payload/sample.mp4"), join(folder, "build/apps/web/public/sample.mp4"));
  const resources = file => JSON.parse(readFileSync(file, "utf8")).bundle.resources;
  const packaged = resources(join(shell, "tauri.conf.json"));
  // build.rs makes the folders in binaries itself.
  const missing = Object.keys(packaged).filter(source => !source.startsWith("binaries/") && !existsSync(join(shell, source)));
  for (const file of readdirSync(join(shell, "src"), { recursive: true })) {
    if (!file.endsWith(".rs") || basename(file) === "tests.rs") continue;
    for (const [, embedded] of readFileSync(join(shell, "src", file), "utf8").matchAll(/include_(?:str|bytes)!\("([^"]+)"\)/g)) {
      if (!existsSync(join(shell, "src", dirname(file), embedded))) missing.push(file + " embeds " + embedded);
    }
  }
  assert.deepEqual(missing, []);
  // The app finds its resources under the same names.
  assert.deepEqual(Object.values(packaged).sort(), Object.values(resources(beside("../../src-tauri/tauri.conf.json"))).sort());
});
