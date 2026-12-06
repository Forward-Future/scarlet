#!/usr/bin/env node
// Runs only the macOS/Darwin-specific JS/TS tests during macOS pull-request checks.
// Full platform-independent JS/TS suites run on Linux (zero queue) and Windows, while
// macOS PR checks still run full workspace build, these platform tests, Python tests, and Rust cargo tests.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const MAC_TEST_PATTERN = /\b(?:darwin|macos|videotoolbox|coreaudio|avfoundation|swift)\b|apple silicon|native-playback/i;

const PACKAGES = [
  { dir: "packages/shared", name: "@scarlet/shared", extra: [] },
  { dir: "packages/timeline", name: "@scarlet/timeline", extra: [] },
  { dir: "packages/render", name: "@scarlet/render", extra: [] },
  { dir: "packages/mcp", name: "@scarlet/mcp", extra: ["--testTimeout=30000"] },
  { dir: "apps/agent", name: "@scarlet/agent", extra: [] },
  { dir: "apps/server", name: "@scarlet/server", extra: [] },
  { dir: "apps/web", name: "@scarlet/web", extra: [] },
];

function walkTests(dir, results = []) {
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === "target") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkTests(full, results);
    } else if (/\.test\.(?:ts|tsx|mjs)$/.test(entry)) {
      results.push(full);
    }
  }
  return results;
}

let totalFiles = 0;
for (const pkg of PACKAGES) {
  const pkgRoot = join(repoRoot, pkg.dir);
  const srcRoot = join(pkgRoot, "src");
  const matches = walkTests(srcRoot)
    .filter(file => MAC_TEST_PATTERN.test(readFileSync(file, "utf8")))
    .map(file => relative(pkgRoot, file).replace(/\\/g, "/"))
    .sort();
  if (matches.length === 0) continue;
  totalFiles += matches.length;
  console.log(`\n==> ${pkg.name}: running ${matches.length} macOS-relevant test file(s)`);
  execFileSync("pnpm", ["--filter", pkg.name, "exec", "vitest", "run", ...pkg.extra, ...matches], {
    cwd: repoRoot,
    stdio: "inherit",
  });
}

const desktopScriptTests = walkTests(join(repoRoot, "apps/desktop/scripts"))
  .map(file => relative(repoRoot, file).replace(/\\/g, "/"))
  .sort();
if (desktopScriptTests.length > 0) {
  totalFiles += desktopScriptTests.length;
  console.log(`\n==> apps/desktop/scripts: running ${desktopScriptTests.length} script test file(s)`);
  execFileSync(process.execPath, ["--test", ...desktopScriptTests], {
    cwd: repoRoot,
    stdio: "inherit",
  });
}

console.log(`\nCompleted ${totalFiles} macOS-relevant test file(s).`);
