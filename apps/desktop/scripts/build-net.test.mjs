import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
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

test("reuse scarlet-artifacts only with matching inputs and binary", { skip: process.platform === "win32" }, t => {
  const root = mkdtempSync(join(tmpdir(), "scarlet-artifacts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["apps/desktop/scripts", "apps/desktop/net/cmd/artifacts", "apps/desktop/net/internal/artifacts", "bin"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  for (const name of ["build-net.mjs", "targets.mjs"]) {
    copyFileSync(new URL(name, import.meta.url), join(root, "apps/desktop/scripts", name));
  }
  const go = join(root, "bin/go");
  writeFileSync(go, `#!/bin/sh
while [ "$1" != "-o" ]; do shift; done
echo artifacts-bin > "$2"
`, { mode: 0o755 });
  const run = (tool = go) => execFileSync(process.execPath, ["apps/desktop/scripts/build-net.mjs", "--artifacts-only"], {
    cwd: root, env: { ...process.env, SCARLET_GO: tool }, encoding: "utf8",
  });
  const mod = join(root, "apps/desktop/net/go.mod");
  const src = join(root, "apps/desktop/net/internal/artifacts/files.go");
  const binary = join(root, "packages/mcp/dist/scarlet-artifacts");
  writeFileSync(mod, "module scarlet/net\n");
  writeFileSync(src, "package artifacts\n");
  run();
  assert.equal(readFileSync(binary, "utf8").trim(), "artifacts-bin");
  // A matching receipt must skip invoking Go completely.
  assert.match(run(join(root, "no-go")), /scarlet-artifacts is up to date/);
  // Changing a source file or corrupting the binary forces a rebuild.
  writeFileSync(src, "package artifacts // changed\n");
  run();
  assert.match(run(join(root, "no-go")), /scarlet-artifacts is up to date/);
  writeFileSync(binary, "damaged");
  run();
  assert.equal(readFileSync(binary, "utf8").trim(), "artifacts-bin");
  // Changing unrelated Go files (e.g. Tailscale main.go) leaves the receipt valid.
  writeFileSync(join(root, "apps/desktop/net/main.go"), "package main // changed\n");
  assert.match(run(join(root, "no-go")), /scarlet-artifacts is up to date/);
});

test("two checkouts that fetch the toolchain at once both build, and keep one whole copy", { skip: process.platform === "win32" }, async t => {
  const root = mkdtempSync(join(tmpdir(), "scarlet-net-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // A Go that looks for its own files for as long as it builds.
  const files = Array.from({ length: 30 }, (_, i) => `part-${i}`);
  mkdirSync(join(root, "archive/go/bin"), { recursive: true });
  mkdirSync(join(root, "archive/go/pkg"));
  for (const name of files) writeFileSync(join(root, "archive/go/pkg", name), "x".repeat(200_000));
  writeFileSync(join(root, "archive/go/bin/go"), `#!/bin/sh
for i in 1 2 3 4 5 6; do
  for n in ${files.join(" ")}; do [ -s "$(dirname "$0")/../pkg/$n" ] || { echo "missing $n" >&2; exit 1; }; done
  sleep 0.05
done
`, { mode: 0o755 });
  const packed = join(root, "go.tar.gz");
  execFileSync("tar", ["-czf", packed, "-C", join(root, "archive"), "go"]);
  const archive = readFileSync(packed);
  // Neither download ends before both have begun.
  const waiting = [];
  const server = createServer((_, res) => {
    waiting.push(res);
    if (waiting.length === 2) for (const each of waiting) each.end(archive);
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const pinned = readFileSync(new URL("build-net.mjs", import.meta.url), "utf8")
    .replace("https://go.dev/dl/", `http://127.0.0.1:${server.address().port}/`)
    .replace(/"tar\.gz", "[0-9a-f]{64}"/g, `"tar.gz", "${createHash("sha256").update(archive).digest("hex")}"`);
  const home = join(root, "home");
  const cache = join(home, process.platform === "darwin" ? "Library/Caches/scarlet-build" : ".cache/scarlet-build");
  // What a build that was stopped long ago left, and what one under way now has.
  const day = 86_400_000;
  for (const [name, age] of [["go1.0.0-old.partial", 2 * day], ["go1.0.0-new.partial-a1b2c3", 0]]) {
    mkdirSync(join(cache, name), { recursive: true });
    utimesSync(join(cache, name), new Date(Date.now() - age), new Date(Date.now() - age));
  }
  const build = async name => {
    const scripts = join(root, name, "apps/desktop/scripts");
    for (const dir of [scripts, join(root, name, "apps/desktop/net")]) mkdirSync(dir, { recursive: true });
    copyFileSync(new URL("targets.mjs", import.meta.url), join(scripts, "targets.mjs"));
    writeFileSync(join(scripts, "build-net.mjs"), pinned);
    const child = spawn(process.execPath, [join(scripts, "build-net.mjs"), "--artifacts-only"], { env: { HOME: home, PATH: process.env.PATH } });
    let said = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { said += chunk; });
    const [code] = await once(child, "close");
    return { code, said };
  };
  for (const { code, said } of await Promise.all([build("one"), build("two")])) assert.equal(code, 0, said);
  const kept = readdirSync(cache);
  assert.equal(kept.length, 2, kept.join(", "));
  assert.ok(kept.includes("go1.0.0-new.partial-a1b2c3"));
  const toolchain = kept.find(name => !name.includes("partial"));
  assert.deepEqual(readdirSync(join(cache, toolchain, "go/pkg")).sort(), [...files].sort());
  // A build that finds the toolchain there clears up too: most of them do.
  const stopped = join(cache, `${toolchain}.partial-d4e5f6`);
  mkdirSync(stopped);
  utimesSync(stopped, new Date(Date.now() - 2 * day), new Date(Date.now() - 2 * day));
  const { code, said } = await build("one");
  assert.equal(code, 0, said);
  assert.deepEqual(readdirSync(cache).sort(), kept.sort());
});
