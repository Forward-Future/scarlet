import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const scratch = mkdtempSync(join(tmpdir(), "scarlet-smart-copy-"));
try {
  const test = join(scratch, "SmartCopy.test");
  const source = fileURLToPath(new URL("./SmartCopy.test.mm", import.meta.url));
  execFileSync("xcrun", ["clang++", "-std=c++17", "-fobjc-arc", "-Wno-deprecated-declarations",
    source, "-framework", "AVFoundation", "-framework", "Foundation", "-framework", "CoreMedia", "-o", test],
    { stdio: "inherit" });
  execFileSync(test, { stdio: "inherit" });
} finally {
  rmSync(scratch, { force: true, recursive: true });
}
