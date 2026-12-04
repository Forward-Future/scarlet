import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Ctx } from "../context.js";
import { openDb } from "../db.js";
import { Paths } from "../paths.js";
import { createApp } from "../app.js";
import { sweepLeftovers, sweepOsTempLeftovers } from "./leftovers.js";
import { seedSkills } from "./skills.js";

let sandbox: string;
beforeEach(() => { sandbox = mkdtempSync(join(tmpdir(), "scarlet-storage-privacy-")); });
afterEach(() => { rmSync(sandbox, { recursive: true, force: true }); });

function windowsFixture(path: string, command: string) {
  return execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", windowsHide: true, env: { ...process.env, SCARLET_TEST_LIBRARY: path } }).trim();
}

function windowsAccessFailure(paths: Paths) {
  try { paths.ensureRoot(); } catch (error) {
    // execFileSync's message includes the whole PowerShell source, including error messages for branches it never took.
    return (error as { stderr?: Buffer }).stderr?.toString().trimStart();
  }
}

it.skipIf(process.platform === "win32")("protects new and existing library contents through their root", () => {
  const paths = new Paths(join(sandbox, "library"));
  paths.ensureRoot();
  expect(statSync(paths.root).mode & 0o777).toBe(0o700);
  openDb(paths.db).close();
  chmodSync(paths.root, 0o755);
  paths.ensureRoot();
  expect(statSync(paths.root).mode & 0o777).toBe(0o700);
});

it("preserves unrelated files and permissions when --data points to a populated shared folder", () => {
  const paths = new Paths(join(sandbox, "other-data"));
  mkdirSync(paths.root);
  openDb(paths.db).close();
  writeFileSync(join(paths.root, "unrelated.txt"), "fixture");
  if (process.platform !== "win32") chmodSync(paths.root, 0o755);
  expect(() => paths.ensureRoot()).toThrow(/Choose an empty directory or an existing Scarlet library/);
  if (process.platform !== "win32") expect(statSync(paths.root).mode & 0o777).toBe(0o755);
  expect(existsSync(paths.tmp)).toBe(false);
});

it.runIf(process.platform === "win32")("applies owner-only library access to existing and new files", () => {
  const paths = new Paths(join(sandbox, "library"));
  mkdirSync(paths.root);
  mkdirSync(paths.tmp);
  mkdirSync(paths.skills);
  openDb(paths.db).close();
  writeFileSync(join(paths.root, "existing.txt"), "fixture");
  // Elevated Windows runners can give files to Administrators by default. Model an editor-owned library with
  // the original inherited grants intact, so ensureRoot still has to secure existing files and future children.
  windowsFixture(paths.root, [
    "$ErrorActionPreference='Stop'",
    "$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().User",
    "foreach ($entry in (Get-ChildItem -LiteralPath $env:SCARLET_TEST_LIBRARY -Force -Recurse)) {",
    "  $acl=$entry.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Owner)",
    "  $acl.SetOwner($user)",
    "  $entry.SetAccessControl($acl)",
    "}",
  ].join("\n"));
  paths.ensureRoot();
  writeFileSync(join(paths.tmp, "new.txt"), "fixture");
  const check = [
    "$ErrorActionPreference='Stop'",
    "$id=[System.Security.Principal.WindowsIdentity]::GetCurrent().User",
    "$root=$env:SCARLET_TEST_LIBRARY",
    "$rootAcl=[System.IO.Directory]::GetAccessControl($root)",
    "if (!$rootAcl.AreAccessRulesProtected) { throw 'Library grants are inherited' }",
    "$existingAcl=[System.IO.File]::GetAccessControl((Join-Path $root 'existing.txt'))",
    "$newAcl=[System.IO.File]::GetAccessControl((Join-Path $root 'tmp/new.txt'))",
    "foreach ($acl in @($rootAcl, $existingAcl, $newAcl)) {",
    "  $rules=$acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])",
    "  if ($rules.Count -ne 1 -or $rules[0].IdentityReference -ne $id) { throw 'Unexpected principal' }",
    "}",
  ].join("\n");
  windowsFixture(paths.root, check);
  // The runner can also give the newly created file to Administrators. Its inherited grants have been checked.
  rmSync(join(paths.tmp, "new.txt"));

  // Reopening a secured library must preserve the file-change stamp used for previews and dialogue evidence.
  const existing = join(paths.root, "existing.txt");
  const stamp = statSync(existing, { bigint: true }).ctimeNs;
  paths.ensureRoot();
  expect(statSync(existing, { bigint: true }).ctimeNs).toBe(stamp);

  // A protected child keeps its explicit grant when its parent permissions change.
  windowsFixture(paths.root, [
    "$ErrorActionPreference='Stop'",
    "$file=Join-Path $env:SCARLET_TEST_LIBRARY 'existing.txt'",
    "$acl=[System.IO.File]::GetAccessControl($file)",
    "$acl.SetAccessRuleProtection($true,$true)",
    "$everyone=[System.Security.Principal.SecurityIdentifier]::new('S-1-1-0')",
    "$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($everyone,'Read','Allow'))",
    "[System.IO.File]::SetAccessControl($file,$acl)",
  ].join(";"));
  expect(windowsAccessFailure(paths)).toMatch(/^The Scarlet library still grants access to another account/);
});

it.runIf(process.platform === "win32")("refuses an existing database owned by another principal", ({ skip }) => {
  const paths = new Paths(join(sandbox, "library"));
  // An ordinary user cannot assign an arbitrary owner. Windows CI runs elevated and exercises this case.
  const admin = windowsFixture(paths.root, [
    "$principal=[System.Security.Principal.WindowsPrincipal]::new([System.Security.Principal.WindowsIdentity]::GetCurrent())",
    "$principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)",
  ].join("\n"));
  if (admin !== "True") return skip();
  mkdirSync(paths.root);
  openDb(paths.db).close();
  windowsFixture(paths.root, [
    "$ErrorActionPreference='Stop'",
    "$file=Join-Path $env:SCARLET_TEST_LIBRARY 'scarlet.db'",
    "$acl=[System.IO.File]::GetAccessControl($file,[System.Security.AccessControl.AccessControlSections]::Owner)",
    "$acl.SetOwner([System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))",
    "[System.IO.File]::SetAccessControl($file,$acl)",
  ].join("\n"));
  expect(windowsAccessFailure(paths)).toMatch(/^A Scarlet library item belongs to another account/);
});

it.skipIf(process.platform === "win32")("sweeps ordinary temporary files and skips linked storage directories", () => {
  const paths = new Paths(join(sandbox, "library"));
  paths.ensureRoot();
  paths.ensureProject("prj_sample");
  const outside = join(sandbox, "outside");
  mkdirSync(outside);
  const kept = join(outside, "old.part.mp4");
  writeFileSync(kept, "fixture");
  const uuid = "01234567-89ab-4cde-8012-3456789abcde";
  const working = ["recording_0123456789ab.wav", "chunk_0123456789ab.wav", "speech_0123456789ab.webm",
    "wcpp_0123456789ab.wav", "wcpp_0123456789ab.json", `${uuid}.wav`, `recording-${uuid}.wav`];
  const unrelated = ["my-recording.wav", "recording_backup.wav", "first-draft.json"];
  working.push(`review-${uuid}.jpg`, `review-${uuid}.pcm`, `screen-text-${uuid}.rgb`, `faces-${uuid}.rgb`);
  for (const name of [...working, ...unrelated]) writeFileSync(join(paths.tmp, name), "fixture");
  // Crashed graphic render work folder with an unfinished movie inside.
  const crashedGraphic = join(paths.tmp, `graphic-${uuid}`);
  mkdirSync(crashedGraphic);
  writeFileSync(join(crashedGraphic, "graphic.mov"), "unfinished");
  // What a killed engine leaves outside the temporary folder: a model's download, the joined parts of an export, a
  // full source cache's part, a screen-text or face save and a voice note's recording that never became a note.
  mkdirSync(join(paths.root, "models"), { recursive: true });
  mkdirSync(join(paths.waveforms("prj_sample"), "..", "renders"), { recursive: true });
  const elsewhere = [join(paths.root, "models", `ggml-large.bin.${uuid}.part`), join(paths.renders("prj_sample"), `rnd_1.mp4.${uuid}.assembly.mp4`),
    join(paths.waveforms("prj_sample"), `med_1.screen-text.json.${uuid}.tmp`), join(paths.waveforms("prj_sample"), `med_1.faces.json.${uuid}.tmp`),
    join(paths.notes("prj_sample"), "note_abc123.webm")];
  // A section's playback copy cut off while it was written. The finished copy beside the section stays.
  const section = join(paths.segments("prj_sample"), "a".repeat(64) + ".mp4.flac-192000.mp4");
  elsewhere.push(`${section}.${uuid}.part.mp4`);
  const stays = [join(paths.root, "models", "ggml-large.bin"), join(paths.renders("prj_sample"), "rnd_1.mp4"), join(paths.notes("prj_sample"), "voice.webm"), section];
  for (const file of [...elsewhere, ...stays]) writeFileSync(file, "fixture");
  rmSync(paths.proxies("prj_sample"), { recursive: true });
  symlinkSync(outside, paths.proxies("prj_sample"), "dir");
  const ctx = { paths, db: { prepare: () => ({ get: () => undefined }) }, log: () => {} } as unknown as Ctx;
  const later = Date.now() + 2 * 86_400_000;
  // Nothing written in the last day goes: a job here or in another engine may still be writing it.
  expect(sweepLeftovers(ctx)).toBe(0);
  expect(sweepLeftovers(ctx, later)).toBe(working.length + elsewhere.length + 1);
  expect(existsSync(crashedGraphic)).toBe(false);
  for (const name of working) expect(existsSync(join(paths.tmp, name))).toBe(false);
  for (const file of elsewhere) expect(existsSync(file)).toBe(false);
  for (const file of stays) expect(existsSync(file)).toBe(true);
  for (const name of unrelated) expect(existsSync(join(paths.tmp, name))).toBe(true);
  expect(existsSync(kept)).toBe(true);
  rmSync(paths.tmp, { recursive: true });
  symlinkSync(outside, paths.tmp, "dir");
  writeFileSync(join(outside, working[0]!), "fixture");
  expect(sweepLeftovers(ctx, later)).toBe(0);
  expect(existsSync(kept)).toBe(true);
  expect(existsSync(join(outside, working[0]!))).toBe(true);
  expect(() => paths.ensureRoot()).toThrow();
});

it("keeps an original just copied in with its source's old times while its import is still being added", () => {
  const paths = new Paths(join(sandbox, "library"));
  paths.ensureRoot();
  paths.ensureProject("prj_sample");
  const copy = join(paths.media("prj_sample"), "med_abc123.mov");
  writeFileSync(copy, "fixture");
  // The copy keeps the recording's times, a month old, and its row isn't written yet.
  const monthAgo = (Date.now() - 30 * 86_400_000) / 1000;
  utimesSync(copy, monthAgo, monthAgo);
  const ctx = { paths, db: { prepare: () => ({ get: () => undefined }) }, log: () => {} } as unknown as Ctx;
  expect(sweepLeftovers(ctx)).toBe(0);
  expect(existsSync(copy)).toBe(true);
  expect(sweepLeftovers(ctx, Date.now() + 2 * 86_400_000)).toBe(1);
  expect(existsSync(copy)).toBe(false);
});

it("seeds regular skill files and skips symbolic and hard links", async () => {
  const seed = join(sandbox, "seed");
  const outside = join(sandbox, "other.txt");
  mkdirSync(join(seed, "ordinary"), { recursive: true });
  mkdirSync(join(seed, "linked"));
  mkdirSync(join(seed, "hardlinked"));
  writeFileSync(join(seed, "ordinary", "SKILL.md"), "Fixture instructions");
  writeFileSync(outside, "Separate fixture");
  if (process.platform !== "win32") symlinkSync(outside, join(seed, "linked", "SKILL.md"));
  linkSync(outside, join(seed, "hardlinked", "SKILL.md"));
  const app = createApp({ dataDir: join(sandbox, "library"), skillsSeedDir: join(sandbox, "empty"), env: {}, log: () => {} });
  try {
    expect(seedSkills(app.ctx, seed)).toBe(1);
    expect(app.ctx.repos.skills.select().map(skill => skill.content)).toEqual(["Fixture instructions"]);
  } finally { await app.ctx.close(); }
});

it("sweeps abandoned proxy checkpoints, empty source chunk dirs, loudness temp files, and crashed scratch dirs", () => {
  const paths = new Paths(join(sandbox, "library"));
  paths.ensureRoot();
  paths.ensureProject("prj_sample");
  const uuid = "01234567-89ab-4cde-8012-3456789abcde";

  // New temp file & scratch dir classes inside library tmp.
  const tmpFiles = [`voice_0123456789ab.wav`, `sfx-${uuid}.wav`, `sgmedia-${uuid}.mp4`, `sg-backdrop-${uuid}.png`];
  for (const f of tmpFiles) writeFileSync(join(paths.tmp, f), "tmp");
  const tmpDirs = [`watch-edit-${uuid}`, `learn-clip-${uuid}`, `learn-audio-${uuid}`, `learn-thumb-${uuid}`, "linked-asset-abc123"];
  for (const d of tmpDirs) {
    mkdirSync(join(paths.tmp, d), { recursive: true });
    writeFileSync(join(paths.tmp, d, "work.bin"), "tmp");
  }
  const handoff = join(paths.tmp, "linked-handoffs", "handoff12345");
  mkdirSync(handoff, { recursive: true });
  writeFileSync(join(handoff, "export.mp4"), "staged");

  // Project-level leftovers: empty source-*, abandoned parts-v1-*, loudness/sound-levels .tmp, luts/looks .part.
  const emptyChunks = join(paths.proxies("prj_sample"), "source-" + "a".repeat(64));
  mkdirSync(emptyChunks, { recursive: true });
  const partsDir = join(paths.proxies("prj_sample"), "parts-v1-" + "b".repeat(64));
  mkdirSync(join(partsDir, "libx264"), { recursive: true });
  writeFileSync(join(partsDir, "libx264", "part-0.mp4"), "partial");
  writeFileSync(join(partsDir, "libx264", "join.ffconcat"), "ffconcat");
  const loudTmp = join(paths.waveforms("prj_sample"), "loudness-" + "c".repeat(32) + ".json.12345.tmp");
  const levelTmp = join(paths.waveforms("prj_sample"), "sound-levels-" + "d".repeat(32) + ".json.12345.tmp");
  writeFileSync(loudTmp, "{}");
  writeFileSync(levelTmp, "{}");
  mkdirSync(join(paths.media("prj_sample"), "luts"), { recursive: true });
  const lutPart = join(paths.media("prj_sample"), "luts", "film.cube.part");
  writeFileSync(lutPart, "part");

  // While a pending cache request exists, parts-v1-* stays for <7d (only inner manifest/part files older than 1d are swept).
  const pausedCtx = {
    paths,
    db: { prepare: (sql: string) => ({ get: () => (sql.includes("source_cache_requests") ? { 1: 1 } : undefined) }) },
    log: () => {},
  } as unknown as Ctx;
  const twoDaysLater = Date.now() + 2 * 86_400_000;
  sweepLeftovers(pausedCtx, twoDaysLater);
  expect(existsSync(partsDir)).toBe(true);
  expect(existsSync(join(partsDir, "libx264", "join.ffconcat"))).toBe(false);
  expect(existsSync(emptyChunks)).toBe(false);
  expect(existsSync(loudTmp)).toBe(false);
  expect(existsSync(levelTmp)).toBe(false);
  expect(existsSync(lutPart)).toBe(false);
  expect(existsSync(handoff)).toBe(false);
  for (const f of tmpFiles) expect(existsSync(join(paths.tmp, f))).toBe(false);
  for (const d of tmpDirs) expect(existsSync(join(paths.tmp, d))).toBe(false);

  // Even a paused checkpoint older than 7 days is cleaned up; or after 1 day once no pending request remains.
  const idleCtx = { paths, db: { prepare: () => ({ get: () => undefined }) }, log: () => {} } as unknown as Ctx;
  expect(sweepLeftovers(idleCtx, twoDaysLater)).toBe(1);
  expect(existsSync(partsDir)).toBe(false);
});

it("sweeps stale Scarlet OS temp directories without touching recent or unrelated folders", () => {
  const fakeTmp = join(sandbox, "os-tmp");
  mkdirSync(fakeTmp, { recursive: true });
  const oldChrome = join(fakeTmp, "scarlet-chrome-abc");
  const oldWebVideo = join(fakeTmp, "scarlet-web-video-xyz");
  const freshConcat = join(fakeTmp, "scarlet-concat-now");
  const unrelatedOld = join(fakeTmp, "other-app-old");
  for (const d of [oldChrome, oldWebVideo, freshConcat, unrelatedOld]) {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "file.tmp"), "data");
  }
  const now = Date.now();
  const twoDaysAgo = new Date(now - 2 * 86_400_000);
  for (const d of [oldChrome, oldWebVideo, unrelatedOld]) {
    utimesSync(join(d, "file.tmp"), twoDaysAgo, twoDaysAgo);
    utimesSync(d, twoDaysAgo, twoDaysAgo);
  }
  const logs: string[] = [];
  expect(sweepOsTempLeftovers(line => logs.push(line), now, fakeTmp)).toBe(2);
  expect(existsSync(oldChrome)).toBe(false);
  expect(existsSync(oldWebVideo)).toBe(false);
  expect(existsSync(freshConcat)).toBe(true);
  expect(existsSync(unrelatedOld)).toBe(true);
  expect(logs).toHaveLength(1);
});
