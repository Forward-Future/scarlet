import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { extractDarwinTestPattern, MAC_RUNTIME_PATTERN, planPackageRuns } from "./run-macos-pr-tests.mjs";

test("MAC_RUNTIME_PATTERN ignores comments and mock platform strings", () => {
  assert.equal(MAC_RUNTIME_PATTERN.test('// macOS VideoToolbox CoreAudio AVFoundation Swift'), false);
  assert.equal(MAC_RUNTIME_PATTERN.test('const host = { platform: "macos", arch: "arm64" };'), false);
  assert.equal(MAC_RUNTIME_PATTERN.test('expect(chromeCandidates("darwin")).toBeTruthy();'), false);
  assert.equal(MAC_RUNTIME_PATTERN.test('if (process.platform === "win32") return;'), false);
  assert.equal(MAC_RUNTIME_PATTERN.test('if (process.platform === "darwin") return;'), true);
  assert.equal(MAC_RUNTIME_PATTERN.test('it.runIf(process.platform === "darwin")("x", () => {})'), true);
  assert.equal(MAC_RUNTIME_PATTERN.test('execFileSync("xcrun", ["swift", "measureLayout.swift"])'), true);
  assert.equal(MAC_RUNTIME_PATTERN.test('execFileSync(measureLayoutBinary(), [])'), true);
  assert.equal(MAC_RUNTIME_PATTERN.test('if (os.platform() === "darwin") {}'), true);
});

test("extractDarwinTestPattern narrows large mixed files and fails open when checks escape tests", () => {
  const filler = Array.from({ length: 30 }, (_, i) => `it("cross-platform ${i}", () => {});`).join("\n");
  const narrowed = extractDarwinTestPattern(
    `${filler}\nit.runIf(process.platform === "darwin")("only on Mac (v1)", () => {});\nit.each(["a", "b"])("handles %s", () => { if (process.platform === "darwin") {} });\n`,
    [MAC_RUNTIME_PATTERN],
  );
  assert.ok(narrowed);
  const re = new RegExp(narrowed);
  assert.equal(re.test("only on Mac (v1)"), true);
  assert.equal(re.test("handles a"), true);
  assert.equal(re.test("cross-platform 0"), false);

  // Check in a helper outside any it() block must fail open.
  const helper = `function helper() { return process.platform === "darwin"; }\n${filler}\n`;
  assert.equal(extractDarwinTestPattern(helper, [MAC_RUNTIME_PATTERN]), null);

  // Dynamic test title must fail open.
  const dynamic = `${filler}\nit(\`case \${1}\`, () => { if (process.platform === "darwin") {} });\n`;
  assert.equal(extractDarwinTestPattern(dynamic, [MAC_RUNTIME_PATTERN]), null);

  // Small file stays un-narrowed.
  assert.equal(extractDarwinTestPattern(`it("mac", () => { if (process.platform === "darwin") {} });`, [MAC_RUNTIME_PATTERN]), null);
});

test("planPackageRuns expands un-narrowed parted files and keeps narrowed files whole", t => {
  const root = mkdtempSync(join(tmpdir(), "scarlet-mac-plan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = join(root, "apps/web/src");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "mock.test.ts"), 'it("mock", () => expect("macos").toBe("macos"));\n');
  writeFileSync(join(src, "small.test.ts"), 'it("small", () => { if (process.platform === "darwin") {} });\n');
  writeFileSync(join(src, "small.part1.test.ts"), 'await import("./small.test");\n');
  writeFileSync(join(src, "small.part2.test.ts"), 'await import("./small.test");\n');
  const many = Array.from({ length: 30 }, (_, i) => `it("t${i}", () => {});`).join("\n");
  writeFileSync(join(src, "big.test.ts"), `${many}\nit("mac only", () => { if (process.platform === "darwin") {} });\n`);
  writeFileSync(join(src, "big.part1.test.ts"), 'await import("./big.test");\n');
  writeFileSync(join(src, "big.part2.test.ts"), 'await import("./big.test");\n');

  const plan = planPackageRuns("apps/web", null, root);
  assert.deepEqual(plan.fullFiles, ["src/small.part1.test.ts", "src/small.part2.test.ts"]);
  assert.deepEqual(plan.narrowed, [{ file: "src/big.test.ts", filter: "mac only" }]);
});
