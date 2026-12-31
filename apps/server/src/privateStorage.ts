import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { windowsAclShell } from "@scarlet/agent/dist/private-files.js";
import { verifyPrivateLibrary } from "./services/headlessWindows.js";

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

// An elevated Windows session can create files owned by BUILTIN\Administrators even in a
// private library. Never adopt a shared tree by tightening its root and then treating it as
// already private on the next launch. Check owners first, before changing a legacy root.
const checkWindowsChildren = `
function Check-Children([bool]$beforeTightening) {
  $pending=[System.Collections.Generic.Stack[System.IO.DirectoryInfo]]::new()
  $pending.Push([System.IO.DirectoryInfo]::new($env:SCARLET_PRIVATE_PATH))
  $repairs=[System.Collections.Generic.List[object]]::new()
  $aclRepairs=[System.Collections.Generic.List[object]]::new()
  $builtinSids=@('S-1-5-18','S-1-5-32-544')
  while ($pending.Count) {
    foreach ($entry in $pending.Pop().EnumerateFileSystemInfos()) {
      # .NET returns minus one for a vanished file. All bits set is not evidence of a link.
      if ([int]$entry.Attributes -eq -1) { if ($same) { exit 88 }; exit 79 }
      if ($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { exit 81 }
      $security=$entry.GetAccessControl([System.Security.AccessControl.AccessControlSections]'Access,Owner')
      $owner=$security.GetOwner([System.Security.Principal.SecurityIdentifier])
      if ($beforeTightening) {
        if ($owner -ne $id) { exit 82 }
      } else {
        $rules=$security.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])
        $hasExtraBuiltin=$false
        $hasDeny=$false
        foreach ($rule in $rules) {
          if ($rule.AccessControlType -eq 'Deny') { $hasDeny=$true; continue }
          if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference -ne $id) {
            if ($same -and !$env:SCARLET_REFUSE_DACL_CHANGE -and $owner -eq $id -and $builtinSids -contains $rule.IdentityReference.Value) {
              $hasExtraBuiltin=$true
            } else {
              exit 83
            }
          }
        }
        if ($hasExtraBuiltin) {
          if ($hasDeny) { exit 83 }
          $aclRepairs.Add($entry)
        }
        if ($owner -ne $id) {
          if (!$same -or $env:SCARLET_REFUSE_DACL_CHANGE -or $owner.Value -ne 'S-1-5-32-544' -or
              $security.AreAccessRulesProtected -or $rules.Count -ne 1 -or !$rules[0].IsInherited -or
              $rules[0].AccessControlType -ne 'Allow' -or $rules[0].IdentityReference -ne $id -or
              $rules[0].FileSystemRights -ne [System.Security.AccessControl.FileSystemRights]::FullControl) { exit 82 }
          $repairs.Add($entry)
        }
      }
      if ($entry -is [System.IO.DirectoryInfo]) { $pending.Push($entry) }
    }
  }
  if ($aclRepairs.Count) {
    if (!$env:SCARLET_REPAIR_ACLS) {
      foreach ($entry in $aclRepairs) {
        [Console]::WriteLine([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($entry.FullName)))
      }
      exit 87
    }
    foreach ($entry in $aclRepairs) {
      if ([Console]::ReadLine() -cne [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($entry.FullName))) { exit 83 }
    }
    if ($null -ne [Console]::ReadLine()) { exit 83 }
    foreach ($entry in $aclRepairs) {
      $entry.Refresh()
      if ([int]$entry.Attributes -eq -1) { exit 79 }
      if ($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { exit 81 }
      $security=$entry.GetAccessControl([System.Security.AccessControl.AccessControlSections]'Access,Owner')
      if ($security.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $id) { exit 83 }
      foreach ($rule in $security.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq 'Deny' -or ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference -ne $id -and $builtinSids -notcontains $rule.IdentityReference.Value)) { exit 83 }
      }
      $entryAcl=$entry.GetAccessControl([System.Security.AccessControl.AccessControlSections]'Access')
      $entryAcl.SetAccessRuleProtection($false,$false)
      foreach ($explicit in @($entryAcl.GetAccessRules($true,$false,[System.Security.Principal.SecurityIdentifier]))) {
        $null=$entryAcl.RemoveAccessRuleSpecific($explicit)
      }
      $entry.SetAccessControl($entryAcl)
      $after=$entry.GetAccessControl([System.Security.AccessControl.AccessControlSections]'Access')
      foreach ($rule in $after.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference -ne $id) { exit 83 }
      }
    }
  }
  if (!$repairs.Count) { return }
  if (!$env:SCARLET_REPAIR_OWNERS) {
    foreach ($entry in $repairs) {
      [Console]::WriteLine([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($entry.FullName)))
    }
    exit 86
  }
  foreach ($entry in $repairs) {
    if ([Console]::ReadLine() -cne [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($entry.FullName))) { exit 82 }
  }
  if ($null -ne [Console]::ReadLine()) { exit 82 }
  foreach ($entry in $repairs) {
    $entry.Refresh()
    if ([int]$entry.Attributes -eq -1) { exit 79 }
    if ($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { exit 81 }
    $security=$entry.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Owner)
    $owner=$security.GetOwner([System.Security.Principal.SecurityIdentifier])
    # A preview and its cached copy can be names of the same file. The first name already fixed both.
    if ($owner -eq $id) {
      $rules=$entry.GetAccessControl().GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])
      if ($rules.Count -ne 1 -or !$rules[0].IsInherited -or $rules[0].AccessControlType -ne 'Allow' -or
          $rules[0].IdentityReference -ne $id -or $rules[0].FileSystemRights -ne [System.Security.AccessControl.FileSystemRights]::FullControl) { exit 82 }
      continue
    }
    if ($owner.Value -ne 'S-1-5-32-544') { exit 82 }
    $security.SetOwner($id)
    $entry.SetAccessControl($security)
    if ($entry.GetAccessControl().GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $id) { exit 82 }
  }
}
`;

// Windows PowerShell's FileInfo has no reliable link count. Only retry with the exact list
// checked here. The second pass checks the private root, every child and every grant again.
function checkedRepairs(root: string, output: Buffer, outsideCode: 82 | 83 = 82) {
  const names = output.toString("ascii").trim().split(/\r?\n/);
  // PowerShell can expand a short Windows profile name. Compare the real locations,
  // then check the original directory entry itself for links before sending it back.
  const library = realpathSync.native(root);
  // A cached playback section can have several names in the same project's renders. Its owner and
  // grants are shared by all of them. Every single name must be present in this same repair pass.
  const previews = new Map<string, { count: bigint; paths: Set<string>; project: string }>();
  for (const name of names) {
    const file = Buffer.from(name, "base64").toString("utf16le");
    if (!isAbsolute(file)) throw new WindowsPrivacyError(outsideCode);
    const child = relative(library, realpathSync.native(file));
    if (!child || isAbsolute(child) || child.split(sep)[0] === "..") throw new WindowsPrivacyError(outsideCode);
    const info = lstatSync(file, { bigint: true });
    if (info.isDirectory() || (info.isFile() && info.nlink === 1n)) continue;
    const parts = child.split(sep);
    const project = parts[1];
    const preview = parts[2] === "renders" && /^rnd_[a-zA-Z0-9_-]+\.mp4$/.test(parts[3] ?? "");
    const cached = parts[2] === "segments" && /^[a-f0-9]{64}\.mp4\.flac-\d+(?:-\d+)?\.section-[a-f0-9]{64}\.mp4$/.test(parts[3] ?? "");
    if (!info.isFile() || info.ino === 0n || parts.length !== 4 || parts[0] !== "projects" || !project ||
        !/^prj_[a-zA-Z0-9_-]+$/.test(project) || (!preview && !cached)) throw new WindowsPrivacyError(81);
    const key = `${info.dev}:${info.ino}`;
    const group = previews.get(key) ?? { count: info.nlink, paths: new Set<string>(), project };
    if (group.count !== info.nlink || group.project !== project) throw new WindowsPrivacyError(81);
    group.paths.add(child.toLowerCase());
    previews.set(key, group);
  }
  for (const { count, paths } of previews.values()) {
    if (BigInt(paths.size) !== count) throw new WindowsPrivacyError(81);
  }
  return names.join("\n") + "\n";
}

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
    kind === "Directory" ? checkWindowsChildren : "",
    `if (!$same) { if ($env:SCARLET_REFUSE_DACL_CHANGE) { exit 84 }; ${kind === "Directory" ? "Check-Children $true;" : ""} [System.IO.${kind}]::SetAccessControl($env:SCARLET_PRIVATE_PATH,$acl) }`,
    // Only an already-private root can use the read-only native scan after a .NET file error
    // (including Windows PowerShell's MAX_PATH limit). Explicit refusals exit directly.
    kind === "Directory" ? "try { Check-Children $false } catch { if ($same -and $_.Exception.GetBaseException() -is [System.IO.IOException]) { exit 88 }; throw }" : "",
  ].join(";");
  const shell = windowsAclShell();
  let repairMode: "owners" | "acls" | undefined;
  let repairedOwners = false;
  let repairedAcls = false;
  let input: string | undefined;
  for (;;) {
    try {
      execFileSync(shell.executable, ["-NoProfile", "-NonInteractive", "-Command", command], {
        env: {
          ...shell.env,
          SCARLET_PRIVATE_PATH: path,
          SCARLET_REFUSE_DACL_CHANGE: refuseChange ?? "",
          SCARLET_REPAIR_OWNERS: repairMode === "owners" ? "1" : "",
          SCARLET_REPAIR_ACLS: repairMode === "acls" ? "1" : "",
        },
        windowsHide: true, stdio: "pipe", input,
        // The first pass names every file to repair. A large library's list is longer than the 1 MB Node reads by default.
        maxBuffer: Infinity,
      });
      return;
    } catch (error) {
      const { status, stdout } = error as { status?: number; stdout?: Buffer };
      if (kind === "File") throw new WindowsPrivacyError(80);
      if (status === 88 && !repairMode && verifyPrivateLibrary(path)) return;
      if (status === 86 && !refuseChange && !repairedOwners && stdout?.length) {
        try { input = checkedRepairs(path, stdout, 82); }
        catch (problem) { throw problem instanceof WindowsPrivacyError ? problem : new WindowsPrivacyError(79); }
        repairMode = "owners";
        repairedOwners = true;
        continue;
      }
      if (status === 87 && !refuseChange && !repairedAcls && stdout?.length) {
        try { input = checkedRepairs(path, stdout, 83); }
        catch (problem) { throw problem instanceof WindowsPrivacyError ? problem : new WindowsPrivacyError(79); }
        repairMode = "acls";
        repairedAcls = true;
        continue;
      }
      throw new WindowsPrivacyError(status === 81 || status === 82 || status === 83 || status === 84 ? status : 79);
    }
  }
}
