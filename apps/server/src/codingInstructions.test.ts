/**
 * The instructions every coding chat is given (AGENTS.md) stay short enough to be read whole. One coding tool stops
 * reading a project's instructions at 32 KiB, so anything past that point is a rule that chat never sees. What the
 * editor chose for each part of the interface lives in docs/design/ instead, one file an area, and AGENTS.md lists
 * them. This test fails when the file outgrows the limit, or when the list and the folder stop matching.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const instructions = readFileSync(join(root, "AGENTS.md"), "utf8");
const LIMIT = 32 * 1024;

it("keeps AGENTS.md short enough for every coding tool to read whole", () => {
  const size = Buffer.byteLength(instructions);
  expect(size, `AGENTS.md is ${size} bytes. Move what one area of the interface needs into its file in docs/design/.`)
    .toBeLessThanOrEqual(LIMIT);
});

it("lists every file of the design record, and only files that exist", () => {
  const listed = [...instructions.matchAll(/^- `docs\/design\/([\w-]+\.md)`/gm)].map(match => match[1]!).sort();
  const onDisk = readdirSync(join(root, "docs", "design")).filter(name => name.endsWith(".md")).sort();
  expect(listed).toEqual(onDisk);
});
