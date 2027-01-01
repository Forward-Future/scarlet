import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "../context.js";
import { openDb } from "../db.js";
import { Paths, startupFileAccess } from "../paths.js";
import { createApp } from "../app.js";
import { verifyPrivateLibrary } from "./headlessWindows.js";
import { sweepLeftovers } from "./leftovers.js";
import { seedSkills } from "./skills.js";

let sandbox: string;
beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "scarlet-storage-privacy-"));
  // The clean-up counts what an engine on this computer left in the system's temporary folder too.
  for (const name of ["TMPDIR", "TEMP"]) vi.stubEnv(name, sandbox);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(sandbox, { recursive: true, force: true });
});

describe("private files at engine startup", () => {
  const platform = process.platform;
  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform });
    vi.restoreAllMocks();
  });

  it.each([
    ["library", "EACCES", "open"], ["token", "EBUSY", "link"], ["session", "EPERM", "rename"],
  ] as const)("retries a temporary Windows lock during %s setup without logging the path", (stage, code, syscall) => {
    const locked = Object.assign(new Error("locked: private name"), { code, syscall, path: "private name" });
    const run = vi.fn().mockImplementationOnce(() => { throw locked; }).mockReturnValue("ready");
    const log = vi.fn();
    expect(startupFileAccess(stage, run, log)).toBe("ready");
    expect(run).toHaveBeenCalledTimes(2);
    expect(log.mock.calls).toEqual([[`[lifecycle] startup-access stage=${stage} operation=${syscall} code=${code} delayMs=50`]]);
  });

  it("fails closed on persistent denial and never retries a blocked permission check or a non-Windows error", () => {
    const denied = Object.assign(new Error("denied"), { code: "EACCES", syscall: "open" });
    const run = vi.fn(() => { throw denied; });
    const log = vi.fn();
    expect(() => startupFileAccess("library", run, log)).toThrow(denied);
    expect(run).toHaveBeenCalledTimes(4);
    expect(Atomics.wait).toHaveBeenCalledTimes(3);
    denied.syscall = "spawnSync private name";
    expect(() => startupFileAccess("library", run, log)).toThrow(denied);
    expect(log.mock.calls.flat().join(" ")).not.toContain("private name");
    Object.defineProperty(process, "platform", { value: "darwin" });
    denied.syscall = "open";
    expect(() => startupFileAccess("library", run, log)).toThrow(denied);
    expect(run).toHaveBeenCalledTimes(6);
  });
});

function windowsFixture(path: string, command: string) {
  return execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", windowsHide: true, env: { ...process.env, SCARLET_TEST_LIBRARY: path } }).trim();
}

function windowsEditorOwner(paths: Paths) {
  windowsFixture(paths.root, [
    "$ErrorActionPreference='Stop'",
    "$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().User",
    "foreach ($entry in (Get-ChildItem -LiteralPath $env:SCARLET_TEST_LIBRARY -Force -Recurse)) {",
    "  $acl=$entry.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Owner)",
    "  $acl.SetOwner($user)",
    "  $entry.SetAccessControl($acl)",
    "}",
  ].join("\n"));
}

function windowsAccessFailure(paths: Paths) {
  try { paths.ensureRoot(); } catch (error) {
    return (error as Error).message;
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

it("preserves unrelated files and permissions when --data points to a populated shared folder", async () => {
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
  windowsEditorOwner(paths);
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
  // Reopening a secured library must preserve the file-change stamp used for previews and dialogue evidence.
  const existing = join(paths.root, "existing.txt");
  const stamp = statSync(existing, { bigint: true }).ctimeNs;
  paths.ensureRoot();
  expect(statSync(existing, { bigint: true }).ctimeNs).toBe(stamp);

  // An editor-owned child carrying stray built-in SYSTEM/Administrators grants (e.g. moved from TEMP) is restored to inherit owner-only access.
  windowsFixture(paths.root, [
    "$ErrorActionPreference='Stop'",
    "$file=Join-Path $env:SCARLET_TEST_LIBRARY 'existing.txt'",
    "$acl=[System.IO.File]::GetAccessControl($file)",
    "$acl.SetAccessRuleProtection($true,$true)",
    "foreach ($sid in @('S-1-5-18','S-1-5-32-544')) {",
    "  $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new($sid),'FullControl','Allow'))",
    "}",
    "[System.IO.File]::SetAccessControl($file,$acl)",
  ].join(";"));
  paths.ensureRoot();
  windowsFixture(paths.root, check);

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

it.runIf(process.platform === "win32")("checks a private library past MAX_PATH and still refuses a junction", () => {
  const paths = new Paths(join(sandbox, "library"));
  paths.ensureRoot();
  openDb(paths.db).close();
  const short = join(paths.tmp, "preview.mp4");
  writeFileSync(short, "fixture");
  // Set the ordinary editor owner before lengthening the path, even on an elevated runner.
  windowsEditorOwner(paths);
  expect(verifyPrivateLibrary(paths.root), "private library before renaming the preview").toBe(true);
  const long = join(paths.tmp, "a".repeat(218) + ".mp4");
  renameSync(short, long);
  expect(long.length).toBeGreaterThan(260);
  expect(verifyPrivateLibrary(paths.root)).toBe(true);
  paths.ensureRoot();
  const outside = join(sandbox, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(paths.tmp, "junction"), "junction");
  expect(verifyPrivateLibrary(paths.root)).toBe(false);
  expect(() => paths.ensureRoot()).toThrow();
});

function elevatedWindowsRunner(path: string) {
  // An ordinary user cannot assign an arbitrary owner. Windows CI runs elevated.
  return windowsFixture(path, [
    "$principal=[System.Security.Principal.WindowsPrincipal]::new([System.Security.Principal.WindowsIdentity]::GetCurrent())",
    "$principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)",
  ].join("\n")) === "True";
}

it.runIf(process.platform === "win32")("reopens a private library created by an elevated Windows session", ({ skip }) => {
  const paths = new Paths(join(sandbox, "library"));
  if (!elevatedWindowsRunner(paths.root)) return skip();
  paths.ensureRoot();
  openDb(paths.db).close();
  writeFileSync(join(paths.tmp, "sample.txt"), "fixture");
  // Two timeline positions reuse one playback preview, even after clearing the cached section.
  paths.ensureProject("prj_sample");
  const preview = join(paths.renders("prj_sample"), "rnd_one.mp4");
  writeFileSync(preview, "preview");
  linkSync(preview, join(paths.renders("prj_sample"), "rnd_two.mp4"));
  // Reproduce the Windows default-owner policy deterministically, independent of the runner's defaults.
  windowsFixture(paths.root, [
    "$ErrorActionPreference='Stop'",
    "$admins=[System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')",
    "foreach ($entry in (Get-ChildItem -LiteralPath $env:SCARLET_TEST_LIBRARY -Force -Recurse)) {",
    "  $acl=$entry.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Owner)",
    "  $acl.SetOwner($admins)",
    "  $entry.SetAccessControl($acl)",
    "}",
  ].join("\n"));
  paths.ensureRoot();
  windowsFixture(paths.root, [
    "$ErrorActionPreference='Stop'",
    "$id=[System.Security.Principal.WindowsIdentity]::GetCurrent().User",
    "foreach ($entry in (Get-ChildItem -LiteralPath $env:SCARLET_TEST_LIBRARY -Force -Recurse)) {",
    "  $acl=$entry.GetAccessControl()",
    "  $rules=$acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])",
    "  if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $id -or $rules.Count -ne 1 -or !$rules[0].IsInherited -or $rules[0].IdentityReference -ne $id) { throw 'Unexpected owner or grants' }",
    "}",
  ].join("\n"));
  const stamp = statSync(paths.db, { bigint: true }).ctimeNs;
  paths.ensureRoot();
  expect(statSync(paths.db, { bigint: true }).ctimeNs).toBe(stamp);
  openDb(paths.db).close();

  // One more name outside the library disqualifies that same preview from repair.
  linkSync(preview, join(sandbox, "outside.mp4"));
  windowsFixture(preview, [
    "$ErrorActionPreference='Stop'",
    "$file=$env:SCARLET_TEST_LIBRARY",
    "$acl=[System.IO.File]::GetAccessControl($file,[System.Security.AccessControl.AccessControlSections]::Owner)",
    "$acl.SetOwner([System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))",
    "[System.IO.File]::SetAccessControl($file,$acl)",
  ].join("\n"));
  expect(windowsAccessFailure(paths)).toMatch(/linked item/);
  rmSync(join(sandbox, "outside.mp4"));
  paths.ensureRoot();

  // Even an otherwise identical grant must not be adopted when it was set explicitly.
  windowsFixture(paths.root, [
    "$ErrorActionPreference='Stop'",
    "$file=Join-Path $env:SCARLET_TEST_LIBRARY 'scarlet.db'",
    "$acl=[System.IO.File]::GetAccessControl($file)",
    "$acl.SetAccessRuleProtection($true,$true)",
    "$acl.SetOwner([System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))",
    "[System.IO.File]::SetAccessControl($file,$acl)",
  ].join("\n"));
  expect(windowsAccessFailure(paths)).toMatch(/^A Scarlet library item belongs to another account/);
});

it.runIf(process.platform === "win32")("refuses an administrator-owned database from outside a private Scarlet library", ({ skip }) => {
  const paths = new Paths(join(sandbox, "library"));
  if (!elevatedWindowsRunner(paths.root)) return skip();
  mkdirSync(paths.root);
  openDb(paths.db).close();
  windowsFixture(paths.root, [
    "$ErrorActionPreference='Stop'",
    "$file=Join-Path $env:SCARLET_TEST_LIBRARY 'scarlet.db'",
    "$acl=[System.IO.File]::GetAccessControl($file,[System.Security.AccessControl.AccessControlSections]::Owner)",
    "$acl.SetOwner([System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))",
    "[System.IO.File]::SetAccessControl($file,$acl)",
  ].join("\n"));
  // A refusal must not make the same untrusted database eligible on the next launch.
  for (let launch = 0; launch < 2; launch++) {
    expect(windowsAccessFailure(paths)).toMatch(/^A Scarlet library item belongs to another account/);
  }
});

it.skipIf(process.platform === "win32")("sweeps ordinary temporary files and skips linked storage directories", async () => {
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
  working.push(`review-${uuid}.jpg`, `review-${uuid}.pcm`, `watch-${uuid}.mp4`, `screen-text-${uuid}.rgb`, `faces-${uuid}.rgb`,
    `frames-text-${uuid}.rgb`, `still-text-${uuid}`, `still-text-${uuid}.rgb`);
  working.push("dict_0123456789ab.wav", "trim_0123456789ab.wav", "ending_0123456789ab.wav", `read-back-${uuid}.wav`, `narration-${uuid}.wav`);
  for (const name of [...working, ...unrelated]) writeFileSync(join(paths.tmp, name), "fixture");
  // Crashed graphic render work folder with an unfinished movie inside.
  const crashedGraphic = join(paths.tmp, `graphic-${uuid}`);
  mkdirSync(crashedGraphic);
  writeFileSync(join(crashedGraphic, "graphic.mov"), "unfinished");
  const crashedSnapshot = join(paths.tmp, `folder-video-${uuid}`);
  mkdirSync(crashedSnapshot);
  writeFileSync(join(crashedSnapshot, "video.mp4"), "temporary");
  const crashedPreview = join(paths.tmp, `preview-stream-${uuid}`);
  mkdirSync(crashedPreview);
  writeFileSync(join(crashedPreview, "indexed.mp4"), "unfinished");
  // What a killed engine leaves outside the temporary folder: a model's download, the joined parts of an export, a
  // full source cache's part, and a screen-text or face save.
  mkdirSync(join(paths.root, "models"), { recursive: true });
  mkdirSync(join(paths.waveforms("prj_sample"), "..", "renders"), { recursive: true });
  mkdirSync(paths.notes("prj_sample"));
  const elsewhere = [join(paths.root, "models", `ggml-large.bin.${uuid}.part`), join(paths.renders("prj_sample"), `rnd_1.mp4.${uuid}.assembly.mp4`),
    join(paths.waveforms("prj_sample"), `med_1.screen-text.json.${uuid}.tmp`), join(paths.waveforms("prj_sample"), `med_1.screen-moments.json.${uuid}.tmp`), join(paths.waveforms("prj_sample"), `med_1.faces.json.${uuid}.tmp`)];
  // A section's playback copy cut off while it was written. The finished copy beside the section stays, and so do voice
  // recordings no note names: the notes can be from a library backup older than they are.
  const section = join(paths.segments("prj_sample"), "a".repeat(64) + ".mp4.flac-192000.mp4");
  elsewhere.push(`${section}.${uuid}.part.mp4`);
  const stays = [join(paths.root, "models", "ggml-large.bin"), join(paths.renders("prj_sample"), "rnd_1.mp4"), join(paths.notes("prj_sample"), "voice.webm"),
    join(paths.notes("prj_sample"), "note_abc123.webm"), section];
  for (const file of [...elsewhere, ...stays]) writeFileSync(file, "fixture");
  rmSync(paths.proxies("prj_sample"), { recursive: true });
  symlinkSync(outside, paths.proxies("prj_sample"), "dir");
  const ctx = { paths, db: { prepare: () => ({ get: () => undefined }) }, log: () => {}, shutdown: new AbortController().signal } as unknown as Ctx;
  const later = Date.now() + 2 * 86_400_000;
  // Nothing written in the last day goes: a job here or in another engine may still be writing it.
  expect(await sweepLeftovers(ctx)).toBe(0);
  expect(await sweepLeftovers(ctx, later)).toBe(working.length + elsewhere.length + 3);
  expect(existsSync(crashedGraphic)).toBe(false);
  expect(existsSync(crashedPreview)).toBe(false);
  expect(existsSync(crashedSnapshot)).toBe(false);
  for (const name of working) expect(existsSync(join(paths.tmp, name))).toBe(false);
  for (const file of elsewhere) expect(existsSync(file)).toBe(false);
  for (const file of stays) expect(existsSync(file)).toBe(true);
  for (const name of unrelated) expect(existsSync(join(paths.tmp, name))).toBe(true);
  expect(existsSync(kept)).toBe(true);
  rmSync(paths.tmp, { recursive: true });
  symlinkSync(outside, paths.tmp, "dir");
  writeFileSync(join(outside, working[0]!), "fixture");
  expect(await sweepLeftovers(ctx, later)).toBe(0);
  expect(existsSync(kept)).toBe(true);
  expect(existsSync(join(outside, working[0]!))).toBe(true);
  expect(() => paths.ensureRoot()).toThrow();
});

it("removes the folders a killed engine was working in, and none that can hold the only copy", async () => {
  const paths = new Paths(join(sandbox, "library"));
  paths.ensureRoot();
  mkdirSync(paths.styleGuidesLibrary, { recursive: true });
  const uuid = "01234567-89ab-4cde-8012-3456789abcde";
  const folder = (...path: string[]) => {
    const dir = join(...path);
    mkdirSync(dir);
    writeFileSync(join(dir, "file"), "fixture");
    return dir;
  };
  const left = [...["learn-clip", "learn-audio", "learn-thumb", "kit"].map(work => folder(paths.tmp, `${work}-${uuid}`)),
    folder(paths.tmp, "linked-asset-aB3xY9"), folder(paths.styleGuidesLibrary, `.learn-${uuid}`), folder(paths.root, ".elevenlabs-sign-in-aB3xY9")];
  // A style's own files wait in these two while another computer's copy, or the one before a kit, takes their place.
  const stays = [folder(paths.tmp, `linked-asset-aB3xY9-old-${uuid}`), folder(paths.tmp, uuid), folder(paths.styleGuidesLibrary, "sg_0123456789ab")];
  const ctx = { paths, db: { prepare: () => ({ get: () => undefined }) }, log: () => {}, shutdown: new AbortController().signal } as unknown as Ctx;
  await sweepLeftovers(ctx);
  expect([...left, ...stays].filter(dir => !existsSync(dir))).toEqual([]);
  await sweepLeftovers(ctx, Date.now() + 2 * 86_400_000);
  expect(left.filter(dir => existsSync(dir))).toEqual([]);
  expect(stays.filter(dir => !existsSync(dir))).toEqual([]);
});

it("keeps an original just copied in with its source's old times while its import is still being added", async () => {
  const paths = new Paths(join(sandbox, "library"));
  paths.ensureRoot();
  paths.ensureProject("prj_sample");
  const copy = join(paths.media("prj_sample"), ".med_abc123.mov.part"), whole = join(paths.media("prj_sample"), "med_abc124.mov");
  // The copy keeps the recording's times, a month old, and its row isn't written yet.
  const monthAgo = (Date.now() - 30 * 86_400_000) / 1000;
  for (const file of [copy, whole]) {
    writeFileSync(file, "fixture");
    utimesSync(file, monthAgo, monthAgo);
  }
  const ctx = { paths, db: { prepare: () => ({ get: () => undefined }) }, log: () => {}, shutdown: new AbortController().signal } as unknown as Ctx;
  expect(await sweepLeftovers(ctx)).toBe(0);
  expect(existsSync(copy)).toBe(true);
  // One that got its name is whole, and nothing says its import never finished.
  expect(await sweepLeftovers(ctx, Date.now() + 2 * 86_400_000)).toBe(1);
  expect(existsSync(whole)).toBe(true);
  expect(existsSync(copy)).toBe(false);
});

it("removes the model copy a stopped CrisperWhisper setup left, and nothing that is installed beside it", async () => {
  const paths = new Paths(join(sandbox, "library"));
  paths.ensureRoot();
  const setup = join(paths.root, "models", "crisperwhisper");
  const copy = join(setup, ".setup-k3v9x2ab");
  const installed = [join(setup, "model"), join(setup, "venv"), join(setup, ".previous-venv")];
  for (const folder of [join(copy, "model"), ...installed]) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "fixture"), "fixture");
  }
  const files = [join(setup, ".setup.lock"), join(setup, ".building-venv"), join(setup, "crisper_cli.py")];
  for (const file of files) writeFileSync(file, "fixture");
  const ctx = { paths, db: { prepare: () => ({ get: () => undefined }) }, log: () => {}, shutdown: new AbortController().signal } as unknown as Ctx;
  // A setup under way is still copying into its own.
  expect(await sweepLeftovers(ctx)).toBe(0);
  expect(existsSync(copy)).toBe(true);
  expect(await sweepLeftovers(ctx, Date.now() + 2 * 86_400_000)).toBe(1);
  expect(existsSync(copy)).toBe(false);
  for (const folder of installed) expect(existsSync(join(folder, "fixture"))).toBe(true);
  for (const file of files) expect(existsSync(file)).toBe(true);
});

it("keeps tracked resumable linked transfers for a week and sweeps untracked device-sends orphans after a day", async () => {
  const paths = new Paths(join(sandbox, "library"));
  paths.ensureRoot();
  const sendsDir = join(paths.root, "device-sends");
  mkdirSync(sendsDir, { recursive: true });
  const trackedId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const orphanId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const trackedFile = join(sendsDir, `${trackedId}.part`);
  const orphanFile = join(sendsDir, `${orphanId}.part`);
  writeFileSync(trackedFile, "resumable");
  writeFileSync(orphanFile, "orphan");
  const deleted: string[] = [];
  const ctx = {
    paths,
    db: {
      prepare: (sql: string) => ({
        get: (id?: string) => (sql.includes("linked_incoming_sends") && id === trackedId ? { 1: 1 } : undefined),
        run: (id?: string) => { if (sql.includes("DELETE FROM linked_incoming_sends") && id) deleted.push(id); },
      }),
    },
    log: () => {},
    shutdown: new AbortController().signal,
  } as unknown as Ctx;

  // Fresh files stay untouched.
  expect(await sweepLeftovers(ctx)).toBe(0);
  expect(existsSync(trackedFile)).toBe(true);
  expect(existsSync(orphanFile)).toBe(true);

  // After 2 days: untracked orphan is removed, tracked resumable transfer stays intact.
  expect(await sweepLeftovers(ctx, Date.now() + 2 * 86_400_000)).toBe(1);
  expect(existsSync(orphanFile)).toBe(false);
  expect(existsSync(trackedFile)).toBe(true);

  // After 8 days: abandoned tracked transfer is swept along with its row.
  expect(await sweepLeftovers(ctx, Date.now() + 8 * 86_400_000)).toBe(1);
  expect(existsSync(trackedFile)).toBe(false);
  expect(deleted).toEqual([trackedId]);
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
