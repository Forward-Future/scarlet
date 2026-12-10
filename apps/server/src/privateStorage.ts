import { execFileSync } from "node:child_process";
import { windowsAclShell } from "@scarlet/agent/dist/private-files.js";

// The desktop reads these startup exit codes even when stderr is still in the pipe.
// Use only the branch PowerShell actually took. Its raw exception echoes the entire
// command, including all the other branches and potentially private paths.
const privacyFailures = {
  79: "Windows could not verify private access to the Scarlet library.",
  80: "Windows could not protect a private file.",
  81: "The Scarlet library contains a linked item. Move it outside the library or choose an empty directory for --data.",
  82: "A Scarlet library item belongs to another account. Use an owner-only library or choose an empty directory for --data.",
  83: "The Scarlet library still grants access to another account. Restrict its existing files to your account or choose an empty directory for --data.",
  84: "Choose an empty directory or an existing Scarlet library for --data so its files can be made private.",
  85: "Windows blocked access during startup.",
};

export class WindowsPrivacyError extends Error {
  constructor(readonly exitCode: keyof typeof privacyFailures) {
    super(privacyFailures[exitCode]);
  }
}

/** Only OS codes are evidence of a denied operation. A stack includes unrelated access-check names. */
export function windowsStartupAccess(error: unknown, platform = process.platform): WindowsPrivacyError | undefined {
  if (error instanceof WindowsPrivacyError) return error;
  if (platform !== "win32") return undefined;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "EACCES" || code === "EPERM" || code === "EBUSY") return new WindowsPrivacyError(85);
}

// A protected or explicit child grant can survive changing the library root. Windows can open a
// known child path without granting traversal on its parents. Leave such permissions for its owner.
const checkWindowsChildren = `
$pending=[System.Collections.Generic.Stack[System.IO.DirectoryInfo]]::new()
$pending.Push([System.IO.DirectoryInfo]::new($env:SCARLET_PRIVATE_PATH))
while ($pending.Count) {
  foreach ($entry in $pending.Pop().EnumerateFileSystemInfos()) {
    if ($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
      exit 81
    }
    $security=$entry.GetAccessControl([System.Security.AccessControl.AccessControlSections]'Access,Owner')
    if ($security.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $id) {
      exit 82
    }
    foreach ($rule in $security.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference -ne $id) {
        exit 83
      }
    }
    if ($entry -is [System.IO.DirectoryInfo]) { $pending.Push($entry) }
  }
}`;

/** Replace inherited and explicit access rules with an owner-only DACL. Library children inherit it. */
export function restrictWindowsAccess(path: string, kind: "File" | "Directory", refuseChange?: string) {
  const inheritance = kind === "Directory" ? "'ContainerInherit,ObjectInherit','None'," : "";
  const command = [
    "$ErrorActionPreference='Stop'",
    "$id=[System.Security.Principal.WindowsIdentity]::GetCurrent().User",
    `$acl=[System.Security.AccessControl.${kind}Security]::new()`,
    "$acl.SetOwner($id)",
    "$acl.SetAccessRuleProtection($true,$false)",
    `$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($id,'FullControl',${inheritance}'Allow'))`,
    `$current=[System.IO.${kind}]::GetAccessControl($env:SCARLET_PRIVATE_PATH)`,
    // Windows may mark even a protected DACL auto-inherited after persisting it. Rewriting equivalent grants
    // propagates to the children and changes the NTFS timestamps used to identify cached source media.
    "$desired=[System.Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)",
    "$actual=[System.Security.AccessControl.RawSecurityDescriptor]::new($current.GetSecurityDescriptorBinaryForm(),0)",
    "$same=$current.AreAccessRulesProtected -and $actual.Owner -eq $id -and $null -ne $actual.DiscretionaryAcl -and $actual.DiscretionaryAcl.Count -eq 1 -and $actual.DiscretionaryAcl[0].Equals($desired.DiscretionaryAcl[0])",
    `if (!$same) { if ($env:SCARLET_REFUSE_DACL_CHANGE) { exit 84 }; [System.IO.${kind}]::SetAccessControl($env:SCARLET_PRIVATE_PATH,$acl) }`,
    kind === "Directory" ? checkWindowsChildren : "",
  ].join(";");
  const shell = windowsAclShell();
  try {
    execFileSync(shell.executable,
      ["-NoProfile", "-NonInteractive", "-Command", command],
      { env: { ...shell.env, SCARLET_PRIVATE_PATH: path, SCARLET_REFUSE_DACL_CHANGE: refuseChange ?? "" }, windowsHide: true, stdio: "pipe" });
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (kind === "File") throw new WindowsPrivacyError(80);
    throw new WindowsPrivacyError(status === 81 || status === 82 || status === 83 || status === 84 ? status : 79);
  }
}
