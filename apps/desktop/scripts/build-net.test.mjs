import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// The release tooling tests run on Linux. Stand in for Go so a cache miss costs
// no downloads or compilation, and a cache hit must work with no toolchain at all.
test("reuse the helper only with matching inputs, binary and notices", { skip: process.platform === "win32" }, t => {
  const root = mkdtempSync(join(tmpdir(), "scarlet-net-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["scripts", "net", "bin"]) mkdirSync(join(root, dir));
  for (const name of ["build-net.mjs", "targets.mjs"]) {
    copyFileSync(new URL(name, import.meta.url), join(root, "scripts", name));
  }
  const go = join(root, "bin/go");
  writeFileSync(join(root, "LICENSE"), "Go license");
  writeFileSync(go, `#!/bin/sh
case "$1" in
  build) while [ "$1" != "-o" ]; do shift; done; echo binary > "$2" ;;
  list) exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const target = "x86_64-unknown-linux-gnu";
  const run = (tool = go) => execFileSync(process.execPath, ["scripts/build-net.mjs", "--target", target], {
    cwd: root, env: { ...process.env, SCARLET_GO: tool }, encoding: "utf8",
  });
  const source = join(root, "net/go.mod");
  const binary = join(root, "src-tauri/binaries/scarlet-net-" + target);
  const notices = join(root, "src-tauri/binaries/scarlet-net-notices.txt");
  writeFileSync(source, "module scarlet/net");
  assert.match(run(), /building scarlet-net/);
  assert.match(run(join(root, "no-go")), /up to date/);
  writeFileSync(source, "module changed");
  assert.match(run(), /building scarlet-net/);
  writeFileSync(binary, "damaged");
  assert.match(run(), /building scarlet-net/);
  assert.equal(readFileSync(binary, "utf8").trim(), "binary");
  writeFileSync(notices, "damaged");
  assert.match(run(), /building scarlet-net/);
  assert.match(readFileSync(notices, "utf8"), /Go license/);
});
