#!/usr/bin/env node
// Runs only the macOS/Darwin-specific JS/TS tests during macOS pull-request checks.
// Full platform-independent JS/TS suites run on Linux and Windows on every PR, and the
// full macOS suite still runs on every Desktop release.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

// Match genuine macOS runtime checks and tools rather than comments or mock strings like `platform: "macos"`.
export const MAC_RUNTIME_PATTERN = new RegExp([
  String.raw`\bprocess\.platform\s*[!=]==?\s*["']darwin["']`,
  String.raw`["']darwin["']\s*[!=]==?\s*process\.platform\b`,
  String.raw`\bos\.platform\(\)`,
  String.raw`\bxcrun\b`,
  String.raw`measureLayout(?:\.swift|Binary\b)`,
  String.raw`\bnativeFrameBinary\b`,
  String.raw`\bnative-playback\b`,
  String.raw`\b(?:hdiutil|codesign|plutil|osascript|pbcopy|pbpaste|otool|lipo|sw_vers|vm_stat|pmset|sysctl)\b`,
].join("|"));

const PACKAGES = [
  { dir: "packages/shared", name: "@scarlet/shared", extra: [] },
  { dir: "packages/timeline", name: "@scarlet/timeline", extra: [] },
  { dir: "packages/render", name: "@scarlet/render", extra: [] },
  { dir: "packages/mcp", name: "@scarlet/mcp", extra: ["--testTimeout=30000"] },
  { dir: "apps/agent", name: "@scarlet/agent", extra: [] },
  { dir: "apps/server", name: "@scarlet/server", extra: [] },
  { dir: "apps/web", name: "@scarlet/web", extra: [] },
];

const TEST_MODIFIERS = new Set(["runIf", "skipIf", "each", "for", "skip", "only", "concurrent", "sequential", "fails", "todo"]);
const MIN_TESTS_TO_NARROW = 25;

let cachedTs;
function loadTypeScript() {
  if (cachedTs !== undefined) return cachedTs;
  try {
    cachedTs = createRequire(import.meta.url)("typescript");
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function titleToRegex(title, isEach) {
  const escaped = escapeRegex(title);
  if (!isEach) return escaped;
  return escaped.replace(/%%|%[sdifjop]|\\\$[a-zA-Z0-9_.]+/g, token => (token === "%%" ? "%" : ".+"));
}

function walkTests(dir, results = []) {
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === "target") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkTests(full, results);
    else if (/\.test\.(?:ts|tsx|mjs)$/.test(entry)) results.push(full);
  }
  return results;
}

/** Discover shared test helpers (such as apps/web/test/*Layout.ts) that invoke measureLayout.swift. */
export function findSwiftHelperPattern(root = repoRoot) {
  const helpers = new Set();
  for (const pkg of PACKAGES) {
    const testDir = join(root, pkg.dir, "test");
    if (!existsSync(testDir)) continue;
    for (const entry of readdirSync(testDir)) {
      if (!/\.(?:ts|tsx|mjs)$/.test(entry)) continue;
      const full = join(testDir, entry);
      if (statSync(full).isFile() && /measureLayout(?:\.swift|Binary\b)/.test(readFileSync(full, "utf8"))) {
        helpers.add(entry.replace(/\.[^.]+$/, ""));
      }
    }
  }
  if (helpers.size === 0) return null;
  return new RegExp(`\\b(?:${[...helpers].sort().map(escapeRegex).join("|")})\\b`);
}

function classifyTestCall(ts, expr) {
  let cur = expr;
  let isEach = false;
  while (true) {
    if (ts.isIdentifier(cur)) {
      return cur.text === "it" || cur.text === "test" ? { isEach } : null;
    }
    if (ts.isPropertyAccessExpression(cur) && TEST_MODIFIERS.has(cur.name.text)) {
      if (cur.name.text === "each" || cur.name.text === "for") isEach = true;
      cur = cur.expression;
      continue;
    }
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression) &&
        ["runIf", "skipIf", "each", "for"].includes(cur.expression.name.text)) {
      if (cur.expression.name.text === "each" || cur.expression.name.text === "for") isEach = true;
      cur = cur.expression.expression;
      continue;
    }
    if (ts.isTaggedTemplateExpression(cur) && ts.isPropertyAccessExpression(cur.tag) &&
        cur.tag.name.text === "each") {
      isEach = true;
      cur = cur.tag.expression;
      continue;
    }
    return null;
  }
}

function findTestBlocks(src, fileName = "file.tsx") {
  const ts = loadTypeScript();
  if (!ts) return null;
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX
    : fileName.endsWith(".ts") ? ts.ScriptKind.TS
    : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true, kind);
  const blocks = [];
  function visit(node) {
    if (ts.isCallExpression(node) && node.arguments.length >= 2) {
      const info = classifyTestCall(ts, node.expression);
      if (info) {
        const arg = node.arguments[0];
        const title = ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg) ? arg.text : null;
        blocks.push({ start: node.getStart(sf), end: node.getEnd(), title, isEach: info.isEach });
        return;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return blocks;
}

/**
 * In a large mixed test file (e.g. SimpleWorkspace.test.tsx with 368 tests where only 3 touch darwin),
 * return a Vitest `-t` regex matching only the tests that contain a macOS runtime check.
 * Fails open (returns null, meaning run the whole file) whenever any check lives outside a test body,
 * a matching test has a dynamic title, TypeScript cannot be loaded, or at least half the tests match.
 */
export function extractDarwinTestPattern(src, patterns, fileName = "file.tsx") {
  const blocks = findTestBlocks(src, fileName);
  if (!blocks || blocks.length < MIN_TESTS_TO_NARROW) return null;
  const hitIndices = [];
  for (const pat of patterns) {
    if (!pat) continue;
    const re = new RegExp(pat.source, pat.flags.includes("g") ? pat.flags : pat.flags + "g");
    let m;
    while ((m = re.exec(src)) !== null) {
      hitIndices.push(m.index);
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  if (hitIndices.length === 0) return null;
  const matched = new Set();
  for (const idx of hitIndices) {
    const owner = blocks.find(b => idx >= b.start && idx < b.end);
    if (!owner || owner.title === null) return null;
    matched.add(owner);
  }
  if (matched.size === 0 || matched.size * 2 >= blocks.length) return null;
  return [...matched].map(b => titleToRegex(b.title, b.isEach)).join("|");
}

function expandPartFiles(fullPath) {
  const match = /^(.*)\.test\.((?:ts|tsx|mjs))$/.exec(basename(fullPath));
  if (!match || /\.part\d+$/.test(match[1])) return [fullPath];
  const [, stem, ext] = match;
  const dir = dirname(fullPath);
  const partRe = new RegExp(`^${escapeRegex(stem)}\\.part\\d+\\.test\\.${ext}$`);
  const parts = readdirSync(dir)
    .filter(name => partRe.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map(name => join(dir, name));
  return parts.length > 0 ? parts : [fullPath];
}

export function planPackageRuns(pkgDir, swiftHelperPattern, root = repoRoot) {
  const pkgRoot = join(root, pkgDir);
  const srcRoot = join(pkgRoot, "src");
  const patterns = swiftHelperPattern ? [MAC_RUNTIME_PATTERN, swiftHelperPattern] : [MAC_RUNTIME_PATTERN];
  const fullFiles = new Set();
  const narrowed = [];
  for (const file of walkTests(srcRoot).sort()) {
    if (/\.part\d+\.test\.(?:ts|tsx|mjs)$/.test(file)) continue;
    const src = readFileSync(file, "utf8");
    if (!patterns.some(pat => pat.test(src))) continue;
    const filter = extractDarwinTestPattern(src, patterns, file);
    if (filter) {
      narrowed.push({ file: relative(pkgRoot, file).replace(/\\/g, "/"), filter });
    } else {
      for (const expanded of expandPartFiles(file)) {
        fullFiles.add(relative(pkgRoot, expanded).replace(/\\/g, "/"));
      }
    }
  }
  return { fullFiles: [...fullFiles].sort(), narrowed };
}

function main() {
  const dryRun = process.argv.includes("--dry-run");
  const swiftHelperPattern = findSwiftHelperPattern(repoRoot);
  let totalFiles = 0;

  for (const pkg of PACKAGES) {
    const { fullFiles, narrowed } = planPackageRuns(
      pkg.dir,
      pkg.dir === "apps/web" ? swiftHelperPattern : null,
      repoRoot,
    );
    if (fullFiles.length > 0) {
      totalFiles += fullFiles.length;
      console.log(`\n==> ${pkg.name}: running ${fullFiles.length} macOS-relevant test file(s)`);
      if (dryRun) {
        for (const f of fullFiles) console.log(`    ${f}`);
      } else {
        execFileSync("pnpm", ["--filter", pkg.name, "exec", "vitest", "run", ...pkg.extra, ...fullFiles], {
          cwd: repoRoot,
          stdio: "inherit",
        });
      }
    }
    for (const { file, filter } of narrowed) {
      totalFiles += 1;
      console.log(`\n==> ${pkg.name}: running macOS-guarded test(s) in ${file}`);
      if (dryRun) {
        console.log(`    -t ${JSON.stringify(filter)}`);
      } else {
        execFileSync("pnpm", ["--filter", pkg.name, "exec", "vitest", "run", ...pkg.extra, file, "-t", filter], {
          cwd: repoRoot,
          stdio: "inherit",
        });
      }
    }
  }

  const desktopScriptTests = walkTests(join(repoRoot, "apps/desktop/scripts"))
    .map(file => relative(repoRoot, file).replace(/\\/g, "/"))
    .sort();
  if (desktopScriptTests.length > 0) {
    totalFiles += desktopScriptTests.length;
    console.log(`\n==> apps/desktop/scripts: running ${desktopScriptTests.length} script test file(s)`);
    if (dryRun) {
      for (const f of desktopScriptTests) console.log(`    ${f}`);
    } else {
      execFileSync(process.execPath, ["--test", ...desktopScriptTests], {
        cwd: repoRoot,
        stdio: "inherit",
      });
    }
  }

  console.log(`\nCompleted ${totalFiles} macOS-relevant test entry/entries.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
