import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "scarlet-clone-video-")));
try {
  const worker = process.argv[2] ?? join(scratch, "scarlet-frames");
  if (!process.argv[2]) {
    const build = fileURLToPath(new URL("./build.mjs", import.meta.url));
    execFileSync(process.execPath, [build, worker, process.arch === "x64" ? "x86_64" : process.arch], { stdio: "inherit" });
  }
  const clone = (...paths) => {
    const result = spawnSync(worker, ["--clone-video", ...paths], { encoding: "utf8", timeout: 3000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes(scratch));
    return result.status;
  };
  const source = join(scratch, "shared recording.mp4");
  const copy = join(scratch, "copy.mp4");
  writeFileSync(source, "frame", { mode: 0o600 });
  assert.equal(clone(source, copy), 0);
  assert.equal(readFileSync(copy, "utf8"), "frame");
  assert.notEqual(statSync(source).ino, statSync(copy).ino);
  assert.equal(statSync(copy).mode & 0o777, 0o600);
  writeFileSync(source, "new frame");
  assert.notEqual(clone(source, copy), 0);
  assert.equal(readFileSync(copy, "utf8"), "frame");

  const link = join(scratch, "link");
  const linkedDir = join(scratch, "linked-dir");
  const directory = mkdtempSync(join(scratch, "not-a-video-"));
  const refused = join(scratch, "refused");
  symlinkSync(source, link);
  symlinkSync(scratch, linkedDir);
  for (const path of [link, join(linkedDir, "shared recording.mp4"), directory, "relative", join(scratch, "missing")]) {
    assert.notEqual(clone(path, refused), 0);
    assert.ok(!existsSync(refused));
  }
  assert.notEqual(clone(source, join(linkedDir, "refused")), 0);
  assert.ok(!existsSync(refused));
  assert.notEqual(clone(source), 0);
} finally {
  rmSync(scratch, { force: true, recursive: true });
}
