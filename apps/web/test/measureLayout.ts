import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SOURCE = join(import.meta.dirname, "measureLayout.swift");
const CACHE_DIR = join(tmpdir(), `scarlet-measure-layout-${process.getuid?.() ?? "user"}`);
let cachedPath: string | undefined;

function swiftVersion(): string {
  try {
    return execFileSync("xcrun", ["swiftc", "--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 }).trim();
  } catch {
    return "unknown";
  }
}

/**
 * Compile `measureLayout.swift` once per source, architecture, and Swift toolchain into a shared temp binary so
 * macOS layout tests avoid recompiling Swift and re-importing AppKit/WebKit on every call. Uses an atomic rename
 * so concurrent Vitest workers never observe a partially written executable.
 */
export function measureLayoutBinary(): string {
  if (cachedPath && existsSync(cachedPath)) return cachedPath;
  const hash = createHash("sha256")
    .update(readFileSync(SOURCE))
    .update("\0")
    .update(process.arch)
    .update("\0")
    .update(swiftVersion())
    .digest("hex")
    .slice(0, 16);
  const binary = join(CACHE_DIR, `measureLayout-${hash}`);
  if (!existsSync(binary)) {
    mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
    const temp = `${binary}.${process.pid}.${randomUUID()}`;
    try {
      execFileSync("xcrun", ["swiftc", SOURCE, "-o", temp], { stdio: "pipe", timeout: 120_000 });
      try {
        renameSync(temp, binary);
      } catch (error) {
        // Another worker finished installing the identical content-hashed binary first.
        if (!existsSync(binary)) throw error;
      }
    } finally {
      rmSync(temp, { force: true });
    }
  }
  cachedPath = binary;
  return binary;
}
