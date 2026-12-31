import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { restrictWindowsAccess, windowsStartupAccess } from "./privateStorage.js";

vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(),
  execFileSync: vi.fn(),
}));

it.each([
  ["Directory", 81, 81, "linked item"],
  ["Directory", 82, 82, "belongs to another account"],
  ["Directory", 83, 83, "grants access to another account"],
  ["Directory", 84, 84, "Choose an empty directory"],
  ["Directory", 1, 79, "library"],
  ["File", 1, 80, "file"],
] as const)("reports only the actual Windows %s check failure (exit %s)", (kind, status, expected, hint) => {
  // execFileSync echoes the whole command on failure, including checks that never ran.
  vi.mocked(execFileSync).mockImplementationOnce(() => {
    throw Object.assign(new Error("private name AreAccessRulesProtected linked item grants access to another account"), {
      status, stderr: Buffer.from("secret folder and user"),
    });
  });
  const check = () => restrictWindowsAccess("private location", kind);
  let failure: unknown;
  try { check(); } catch (error) { failure = error; }
  expect(failure).toMatchObject({ exitCode: expected, message: expect.stringContaining(hint) });
  expect(String(failure)).not.toMatch(/private name|private location|secret folder|AreAccessRulesProtected/);
  expect(vi.mocked(execFileSync).mock.lastCall?.[2]).toMatchObject({ stdio: "pipe" });
});

it("distinguishes real Windows startup denials from text in a call stack", () => {
  for (const code of ["EACCES", "EPERM", "EBUSY"]) {
    const blocked = Object.assign(new Error("private path"), { code });
    expect(windowsStartupAccess(blocked, "win32")?.exitCode).toBe(85);
    expect(windowsStartupAccess(blocked, "darwin")).toBeUndefined();
  }
  expect(windowsStartupAccess(new Error("at startupFileAccess"), "win32")).toBeUndefined();
  expect(windowsStartupAccess({ code: "ENOENT" }, "win32")).toBeUndefined();
});

it("only retries Windows owner repair for checked, single-link library entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "scarlet-repair-"));
  try {
    const parent = join(dir, "profile");
    const root = join(parent, "library");
    const alias = join(dir, "alias");
    const file = join(root, "évidence.txt");
    const other = join(dir, "outside.txt");
    mkdirSync(root, { recursive: true });
    symlinkSync(parent, alias, "junction");
    writeFileSync(file, "fixture");
    const run = vi.mocked(execFileSync);
    function request(entry: string) {
      run.mockClear();
      const encoded = Buffer.from(entry, "utf16le").toString("base64");
      run.mockImplementationOnce(() => {
        throw Object.assign(new Error("private"), { status: 86, stdout: Buffer.from(encoded + "\r\n") });
      });
      return encoded;
    }
    const checked = request(file);
    restrictWindowsAccess(root, "Directory");
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.lastCall?.[2]).toMatchObject({ input: checked + "\n", env: { SCARLET_REPAIR_OWNERS: "1" } });

    // Windows may give Node the short profile path while PowerShell expands it.
    request(file);
    restrictWindowsAccess(join(alias, "library"), "Directory");
    expect(run).toHaveBeenCalledTimes(2);

    linkSync(file, other);
    request(file);
    expect(() => restrictWindowsAccess(root, "Directory")).toThrow(/linked item/);
    expect(run).toHaveBeenCalledTimes(1);
    request(other);
    expect(() => restrictWindowsAccess(root, "Directory")).toThrow(/belongs to another account/);
    expect(run).toHaveBeenCalledTimes(1);
    request(file);
    expect(() => restrictWindowsAccess(root, "Directory", "not a library")).toThrow(/could not verify/);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("only retries Windows ACL-inheritance repair for checked, single-link library entries and chains before owner repair", () => {
  const dir = mkdtempSync(join(tmpdir(), "scarlet-acl-repair-"));
  try {
    const root = join(dir, "library");
    const file = join(root, "clip.txt");
    const other = join(dir, "outside.txt");
    const linked = join(dir, "linked.txt");
    mkdirSync(root, { recursive: true });
    writeFileSync(file, "fixture");
    writeFileSync(other, "outside");
    const run = vi.mocked(execFileSync);
    const failWith = (status: number, entry: string) => {
      const encoded = Buffer.from(entry, "utf16le").toString("base64");
      run.mockImplementationOnce(() => {
        throw Object.assign(new Error("private"), { status, stdout: Buffer.from(encoded + "\r\n") });
      });
      return encoded;
    };

    run.mockClear();
    const encodedAcl = failWith(87, file);
    const encodedOwner = failWith(86, file);
    restrictWindowsAccess(root, "Directory");
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls[1]?.[2]).toMatchObject({ input: encodedAcl + "\n", env: { SCARLET_REPAIR_ACLS: "1", SCARLET_REPAIR_OWNERS: "" } });
    expect(run.mock.calls[2]?.[2]).toMatchObject({ input: encodedOwner + "\n", env: { SCARLET_REPAIR_ACLS: "", SCARLET_REPAIR_OWNERS: "1" } });

    run.mockClear();
    failWith(87, other);
    expect(() => restrictWindowsAccess(root, "Directory")).toThrow(/grants access to another account/);
    expect(run).toHaveBeenCalledTimes(1);

    run.mockClear();
    failWith(87, file);
    expect(() => restrictWindowsAccess(root, "Directory", "not a library")).toThrow(/could not verify/);
    expect(run).toHaveBeenCalledTimes(1);

    linkSync(file, linked);
    run.mockClear();
    failWith(87, file);
    expect(() => restrictWindowsAccess(root, "Directory")).toThrow(/linked item/);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("repairs the owners in a library of thousands of files", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "scarlet-repair-"));
  try {
    const file = join(dir, "footage.txt");
    writeFileSync(file, "fixture");
    const encoded = Buffer.from(file, "utf16le").toString("base64");
    const files = Math.ceil(2 ** 20 / encoded.length);
    const run = vi.mocked(execFileSync);
    run.mockClear();
    // Node reads the list from a real process, so its own limit on what one may print applies.
    run.mockImplementationOnce((_file, _args, options) => actual.execFileSync(process.execPath,
      ["-e", `process.stdout.write(${JSON.stringify(encoded + "\r\n")}.repeat(${files})); process.exitCode = 86`], options));
    restrictWindowsAccess(dir, "Directory");
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.lastCall?.[2]?.input).toBe((encoded + "\n").repeat(files));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([86, 87])("repairs only fully accounted-for playback links in one private project (exit %s)", status => {
  const dir = mkdtempSync(join(tmpdir(), "scarlet-preview-"));
  const library = join(dir, "library");
  const project = join(library, "projects", "prj_sample");
  const cache = join(project, "segments", `${"a".repeat(64)}.mp4.flac-192000.section-${"b".repeat(64)}.mp4`);
  const preview = join(project, "renders", "rnd_sample.mp4");
  const run = vi.mocked(execFileSync);
  function repair(...files: string[]) {
    run.mockClear();
    const output = files.map(file => Buffer.from(file, "utf16le").toString("base64")).join("\r\n");
    run.mockImplementationOnce(() => { throw Object.assign(new Error("private"), { status, stdout: Buffer.from(output) }); });
    return () => restrictWindowsAccess(library, "Directory");
  }
  try {
    mkdirSync(join(project, "segments"), { recursive: true });
    mkdirSync(join(project, "renders"));
    writeFileSync(cache, "preview");
    linkSync(cache, preview);
    expect(repair(cache, preview)).not.toThrow();
    expect(run).toHaveBeenCalledTimes(2);
    expect(repair(cache, cache)).toThrow(/linked item/);
    expect(repair(cache)).toThrow(/linked item/);
    const other = join(library, "projects", "prj_other", "renders");
    mkdirSync(other, { recursive: true });
    const copy = join(other, "rnd_other.mp4");
    linkSync(cache, copy);
    expect(repair(cache, preview, copy)).toThrow(/linked item/);
    linkSync(cache, join(dir, "outside.mp4"));
    expect(repair(cache, preview)).toThrow(/linked item/);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("accepts long paths only after a complete independent privacy check, never on a policy denial", async () => {
  const helper = await import("./services/headlessWindows.js");
  const verify = vi.spyOn(helper, "verifyPrivateLibrary").mockReturnValue(true);
  const check = (status: number) => {
    vi.mocked(execFileSync).mockImplementationOnce(() => { throw Object.assign(new Error("private path"), { status }); });
    return () => restrictWindowsAccess("library", "Directory");
  };
  try {
    expect(check(88)).not.toThrow();
    expect(verify).toHaveBeenCalledWith("library");
    for (const status of [1, 81, 82, 83, 84]) expect(check(status)).toThrow();
    expect(verify).toHaveBeenCalledTimes(1);
    verify.mockReturnValue(false);
    expect(check(88)).toThrow(/could not verify/);
  } finally {
    verify.mockRestore();
  }
});
