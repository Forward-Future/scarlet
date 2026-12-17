import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, onTestFinished } from "vitest";
import { privateDirectory, privateFile, windowsAclShell, writePrivateFile } from "./private-files.js";

const execFileAsync = promisify(execFile);

/** Owner, protection and allow rules of a path, read back through PowerShell itself. */
async function aclOf(path: string, kind: "Directory" | "File") {
  const shell = windowsAclShell();
  const script = [
    "$ErrorActionPreference='Stop'",
    "$id=[System.Security.Principal.WindowsIdentity]::GetCurrent().User",
    `$a=[System.IO.${kind}]::GetAccessControl($env:SCARLET_TEST_PATH)`,
    "[pscustomobject]@{owner=$a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; me=$id.Value; prot=$a.AreAccessRulesProtected; rules=@($a.Access | ForEach-Object { $sid=$_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value; \"$sid|$($_.AccessControlType)\" })} | ConvertTo-Json -Compress",
  ].join(";");
  const { stdout } = await execFileAsync(shell.executable, ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true, env: { ...shell.env, SCARLET_TEST_PATH: path },
  });
  return JSON.parse(stdout) as { owner: string; me: string; prot: boolean; rules: string[] };
}

// Runs the real Windows PowerShell access-list script (unlike private-files.windows.test.ts, which mocks
// the child process). Only the already-owned-by-current-user case can be staged without another account:
// SetOwner must be skipped for it, which is the case that failed on volumes like a non-system TMP drive.
describe.skipIf(process.platform !== "win32")("private files on Windows (real PowerShell)", () => {
  it("protects a new folder and file owned by the current user", async () => {
    const root = await mkdtemp(join(tmpdir(), "scarlet-private-live-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const dir = join(root, "home");
    await privateDirectory(dir);
    await writePrivateFile(join(dir, "auth.json"), '{"provider":{"type":"api","key":"live"}}');
    expect(await readFile(join(dir, "auth.json"), "utf8")).toContain("live");

    const existing = join(dir, "agent.json");
    await writeFile(existing, "x");
    await privateFile(existing);
    expect(await readFile(existing, "utf8")).toBe("x");

    // Protecting must have happened, not just been claimed: owned by the current user alone, no other grants.
    for (const [path, kind] of [[dir, "Directory"], [existing, "File"]] as const) {
      const acl = await aclOf(path, kind);
      expect(acl.owner).toBe(acl.me);
      expect(acl.prot).toBe(true);
      expect(acl.rules).toEqual([`${acl.me}|Allow`]);
    }
  });
});
