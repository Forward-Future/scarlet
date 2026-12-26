// TEMPORARY, for a draft pull request only. Times the Windows library check and compares candidates' verdicts.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../..");
const work = mkdtempSync(join(tmpdir(), "scarlet-check-"));
const source = readFileSync(join(repo, "apps/server/src/privateStorage.ts"), "utf8").replaceAll("\r\n", "\n");
const replaceOnce = (text, from, to) => {
  if (text.split(from).length !== 2) throw new Error("Not exactly one: " + from);
  return text.replace(from, () => to);
};

// Every variant is the shipped function with only the lines below changed.
const read = "      $security=$entry.GetAccessControl([System.Security.AccessControl.AccessControlSections]'Access,Owner')\n      $owner=$security.GetOwner([System.Security.Principal.SecurityIdentifier])\n      if ($beforeTightening) {";
const head = "  while ($pending.Count) {\n    foreach ($entry in $pending.Pop().EnumerateFileSystemInfos()) {\n      if ($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { exit 81 }\n";
const push = "      if ($entry -is [System.IO.DirectoryInfo]) { $pending.Push($entry) }\n    }\n  }\n";
function memo(text) {
  text = replaceOnce(text, head, "  $clean=[System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)\n  $sections=[System.Security.AccessControl.AccessControlSections]'Access,Owner'\n  $link=[System.IO.FileAttributes]::ReparsePoint\n" + head.replace("[System.IO.FileAttributes]::ReparsePoint", "$link"));
  text = replaceOnce(text, read, `      $security=$entry.GetAccessControl($sections)
      $form=[Convert]::ToBase64String($security.GetSecurityDescriptorBinaryForm())
      if ($clean.Contains($form)) {
        if ($entry -is [System.IO.DirectoryInfo]) { $pending.Push($entry) }
        continue
      }
      $listed=$repairs.Count+$aclRepairs.Count
      $owner=$security.GetOwner([System.Security.Principal.SecurityIdentifier])
      if ($beforeTightening) {`);
  return replaceOnce(text, push, "      if ($repairs.Count+$aclRepairs.Count -eq $listed) { $null=$clean.Add($form) }\n" + push);
}
const load = async (name, text) => {
  const folder = join(work, name);
  mkdirSync(folder);
  text = replaceOnce(text, 'from "@scarlet/agent/dist/private-files.js"', `from ${JSON.stringify(pathToFileURL(join(repo, "apps/agent/src/private-files.ts")).href)}`);
  // Lets a case change the library between the first pass and the repair pass.
  text = replaceOnce(text, 'import { execFileSync } from "node:child_process";', `import { execFileSync as realExec } from "node:child_process";
const execFileSync = (...args) => { try { return realExec(...args); } catch (error) { globalThis.passes?.push([error.status, String(error.stdout)]); globalThis.between?.(); globalThis.between = undefined; throw error; } };`);
  // Node only strips types, so spell out the one constructor shorthand.
  text = replaceOnce(text, "constructor(readonly exitCode: keyof typeof privacyFailures) {\n    super(privacyFailures[exitCode]);", "exitCode;\n  constructor(exitCode) {\n    super(privacyFailures[exitCode]);\n    this.exitCode = exitCode;");
  const file = join(folder, "check.ts");
  writeFileSync(file, text);
  return (await import(pathToFileURL(file).href)).restrictWindowsAccess;
};
const today = await load("today", source);
const seen = await load("seen", memo(source));

const shell = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
const ps = (script, path = "") => execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop';" + script], { encoding: "utf8", env: { ...process.env, T: path, PSModulePath: join(dirname(shell), "Modules") }, maxBuffer: Infinity });

const walk = body => `$p=[System.Collections.Generic.Stack[System.IO.DirectoryInfo]]::new();$p.Push([System.IO.DirectoryInfo]::new($env:T));$n=0;while($p.Count){foreach($e in $p.Pop().EnumerateFileSystemInfos()){${body};if($e -is [System.IO.DirectoryInfo]){$p.Push($e)}}}`;
const compiled = parallel => `Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.IO; using System.Security.AccessControl; using System.Security.Principal; using System.Threading.Tasks;
public static class C {
  static void One(FileSystemInfo e, SecurityIdentifier id) {
    if ((e.Attributes & FileAttributes.ReparsePoint) != 0) throw new Exception("81");
    var s = e is DirectoryInfo ? (FileSystemSecurity)((DirectoryInfo)e).GetAccessControl(AccessControlSections.Access | AccessControlSections.Owner) : ((FileInfo)e).GetAccessControl(AccessControlSections.Access | AccessControlSections.Owner);
    if (!s.GetOwner(typeof(SecurityIdentifier)).Equals(id)) throw new Exception("82");
    foreach (FileSystemAccessRule r in s.GetAccessRules(true, true, typeof(SecurityIdentifier))) if (r.AccessControlType == AccessControlType.Allow && !r.IdentityReference.Equals(id)) throw new Exception("83");
  }
  static IEnumerable<FileSystemInfo> All(string root) {
    var p = new Stack<DirectoryInfo>(); p.Push(new DirectoryInfo(root));
    while (p.Count > 0) foreach (var e in p.Pop().EnumerateFileSystemInfos()) { yield return e; var d = e as DirectoryInfo; if (d != null) p.Push(d); }
  }
  public static void Run(string root) { var id = WindowsIdentity.GetCurrent().User;
    ${parallel ? "Parallel.ForEach(All(root), e => One(e, id));" : "foreach (var e in All(root)) One(e, id);"} }
}
'@
[C]::Run($env:T)`;
const variants = {
  "today": path => today(path, "Directory"),
  "seen before": path => seen(path, "Directory"),
  "- shell only": path => ps("exit 0", path),
  "- list only": path => ps(walk("$n++"), path),
  "- list + read": path => ps(walk("$s=$e.GetAccessControl('Access,Owner')"), path),
  "- compiled": path => ps(compiled(false), path),
  "- compiled, parallel": path => ps(compiled(true), path),
};
function library(count) {
  const root = join(work, "library-" + count);
  mkdirSync(root);
  today(root, "Directory");
  mkdirSync(join(root, "projects"));
  // About 200 files a folder, four levels down, like previews and waveforms.
  for (let made = 0, folder; made < count; made++) {
    if (made % 200 === 0) mkdirSync(folder = join(root, "projects", "prj_" + Math.floor(made / 1000), "segments", "part_" + made / 200), { recursive: true });
    writeFileSync(join(folder, `segment-${made}.bin`), "fixture");
  }
  return root;
}
const median = list => [...list].sort((a, b) => a - b)[list.length >> 1];
function time(root, names, rounds) {
  const times = Object.fromEntries(names.map(name => [name, []]));
  for (let round = 0; round < rounds; round++) for (const name of round % 2 ? [...names].reverse() : names) {
    const started = performance.now();
    variants[name](root);
    times[name].push(performance.now() - started);
  }
  return times;
}
const show = (label, times) => { for (const [name, list] of Object.entries(times)) console.log(`${String(label).padEnd(20)}${name.padEnd(24)}median ${(median(list) / 1000).toFixed(2)} s   range ${(Math.min(...list) / 1000).toFixed(2)}-${(Math.max(...list) / 1000).toFixed(2)}  n=${list.length}`); };

console.log(`cpu ${cpus()[0].model} x${cpus().length}`);
try { console.log(ps("$s=Get-MpComputerStatus; \"Defender real-time: $($s.RealTimeProtectionEnabled)\"; $PSVersionTable.PSVersion.ToString()")); } catch { console.log("Defender status unavailable"); }

if (process.argv.includes("--times")) {
  const disk = join(work, "cold.vhdx"), script = join(work, "disk.txt");
  writeFileSync(script, `create vdisk file="${disk}" maximum=6000 type=expandable\r\nselect vdisk file="${disk}"\r\nattach vdisk\r\ncreate partition primary\r\nformat fs=ntfs quick\r\nassign letter=S\r\n`);
  execFileSync("diskpart", ["/s", script], { stdio: "pipe" });
  // Dismounting drops everything Windows remembers about the volume. The next use mounts it again and reads the disk.
  const forget = () => execFileSync("fsutil", ["volume", "dismount", "S:"], { stdio: "pipe" });
  const defender = () => { try { return ps("(Get-MpComputerStatus).RealTimeProtectionEnabled").trim(); } catch { return "unknown"; } };
  const roots = {};
  for (const count of [8000, 40000, 100000]) {
    const root = roots[count] = "S:\\library-" + count;
    mkdirSync(root);
    today(root, "Directory");
    for (let made = 0, folder; made < count; made++) {
      if (made % 200 === 0) mkdirSync(folder = join(root, "projects", "prj_" + Math.floor(made / 2000), "segments", "part_" + made / 200), { recursive: true });
      writeFileSync(join(folder, `segment-${made}.bin`), "fixture");
    }
    console.log("made " + count);
  }
  const measure = label => {
    for (const [count, root] of Object.entries(roots)) {
      const cold = {}, warm = {};
      for (let round = 0; round < 3; round++) for (const name of ["today", "seen before", "- compiled, parallel"]) {
        for (const [times, fresh] of [[cold, true], [warm, false]]) {
          if (fresh) forget();
          const started = performance.now();
          variants[name](root);
          (times[name] ??= []).push(performance.now() - started);
        }
      }
      show(`${count} cold${label}`, cold);
      show(`${count} warm${label}`, warm);
    }
  };
  console.log("Defender real-time: " + defender());
  measure("");
  try { ps("Set-Service WinDefend -StartupType Automatic -ErrorAction SilentlyContinue; Start-Service WinDefend -ErrorAction SilentlyContinue; Set-MpPreference -DisableRealtimeMonitoring $false; Get-MpPreference | Select-Object -ExpandProperty ExclusionPath | ForEach-Object { Remove-MpPreference -ExclusionPath $_ }; Start-Sleep 10"); } catch (error) { console.log("Defender could not be turned on: " + String(error.stderr).split("\n")[0]); }
  console.log("Defender real-time: " + defender());
  if (defender() === "True") measure(" AV");
}

// ---- The same verdict, the same repairs and the same access lists afterwards, in every bad case.
const me = "$id=[System.Security.Principal.WindowsIdentity]::GetCurrent().User;";
const rule = (sid, rights = "FullControl", kind = "Allow", flags = "") => `$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new('${sid}'),'${rights}',${flags}'${kind}'));`;
const change = (type, relative, body) => root => ps(`${me}$f=Join-Path $env:T '${relative}';$acl=[System.IO.${type}]::GetAccessControl($f,'Access');${body}[System.IO.${type}]::SetAccessControl($f,$acl)`, root);
const owner = (relative, sid) => root => ps(`$f=Join-Path $env:T '${relative}';$null=& icacls.exe $f /setowner '*${sid}';if($LASTEXITCODE){throw 'owner'}`, root);
const deep = "projects\\prj_1\\segments\\file-07.bin", folder = "projects\\prj_1\\segments";
const both = (...steps) => root => steps.forEach(step => step(root));
const inherited = "'ContainerInherit,ObjectInherit','None',";
const builtin = rule("S-1-5-18") + rule("S-1-5-32-544");
const admins = "S-1-5-32-544", everyone = "S-1-1-0";
const cases = {
  "untouched": () => {},
  "everyone can read a deep file": change("File", deep, rule(everyone, "Read")),
  "everyone, protected deep file": change("File", deep, "$acl.SetAccessRuleProtection($true,$true);" + rule(everyone, "Read")),
  "inherited access from a deep folder": change("Directory", folder, rule(everyone, "Read", "Allow", inherited)),
  "inherit-only access on a deep folder": change("Directory", folder, rule(everyone, "Read", "Allow", "'ObjectInherit','InheritOnly',")),
  "deep file owned by SYSTEM": owner(deep, "S-1-5-18"),
  "deep file owned by Users": owner(deep, "S-1-5-32-545"),
  "deep folder owned by SYSTEM": owner(folder, "S-1-5-18"),
  "deep file owned by Administrators (repaired)": owner(deep, admins),
  "deep folder owned by Administrators (repaired)": owner(folder, admins),
  "every item owned by Administrators (repaired)": root => ps(`$null=& icacls.exe (Join-Path $env:T '*') /setowner '*${admins}' /t`, root),
  "Administrators owner, explicit grant": both(change("File", deep, "$acl.SetAccessRuleProtection($true,$true);"), owner(deep, admins)),
  "Administrators owner, extra grant": both(change("File", deep, rule(everyone, "Read")), owner(deep, admins)),
  "SYSTEM and Administrators grants (repaired)": change("File", deep, builtin),
  "the same grants on a folder (repaired)": change("Directory", folder, builtin),
  "both repairs": both(change("File", deep, builtin), owner("projects\\prj_1\\segments\\file-09.bin", admins)),
  "built-in grant with a deny": change("File", deep, builtin + rule(everyone, "WriteAttributes", "Deny")),
  "only a deny": change("File", deep, rule(everyone, "WriteAttributes", "Deny")),
  "protected file, own grant only": change("File", deep, "$acl.SetAccessRuleProtection($true,$true);"),
  "read-only own grant": change("File", deep, "$acl.SetAccessRuleProtection($true,$false);$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($id,'Read','Allow'));"),
  "no access list (null)": change("File", deep, "$acl.SetSecurityDescriptorSddlForm('D:NO_ACCESS_CONTROL','Access');"),
  "empty access list": change("File", deep, "$acl.SetSecurityDescriptorSddlForm('D:P','Access');"),
  "deep junction": root => ps("$null=New-Item -ItemType Junction -Path (Join-Path $env:T 'projects\\prj_1\\segments\\link') -Target $env:SystemRoot", root),
  "deep file link": root => ps(`$null=New-Item -ItemType SymbolicLink -Path (Join-Path $env:T 'projects\\prj_1\\link.bin') -Target (Join-Path $env:T '${deep}')`, root),
  "hard link to a repairable file": both(owner(deep, admins), root => ps(`$null=New-Item -ItemType HardLink -Path (Join-Path $env:T 'other.bin') -Target (Join-Path $env:T '${deep}')`, root)),
  "root shared with everyone (tightened)": change("Directory", ".", rule(everyone, "Read", "Allow", inherited)),
  "root shared, a child owned by SYSTEM": both(change("Directory", ".", rule(everyone, "Read", "Allow", inherited)), owner(deep, "S-1-5-18")),
  "root shared, a child owned by Administrators": both(change("Directory", ".", rule(everyone, "Read", "Allow", inherited)), owner(deep, admins)),
  "root shared, a protected child": both(change("Directory", ".", rule(everyone, "Read", "Allow", inherited)), change("File", deep, "$acl.SetAccessRuleProtection($true,$true);")),
};
const badLater = root => change("File", "projects\\prj_0\\segments\\file-03.bin", rule(everyone, "Read"))(root);
const linkLater = cases["deep junction"];
const runs = Object.entries(cases).map(([name, make]) => ({ name, make }));
for (const name of ["untouched", "SYSTEM and Administrators grants (repaired)", "deep file owned by Administrators (repaired)", "root shared with everyone (tightened)", "deep junction", "deep file owned by SYSTEM"]) runs.push({ name: name + " / not a library", make: cases[name], refuse: "not a library" });
runs.push({ name: "bad file appears between passes", make: cases["deep file owned by Administrators (repaired)"], between: badLater });
runs.push({ name: "link appears between passes", make: cases["SYSTEM and Administrators grants (repaired)"], between: linkLater });
runs.push({ name: "another repairable file appears between passes", make: cases["deep file owned by Administrators (repaired)"], between: owner("projects\\prj_0\\segments\\file-03.bin", admins) });

if (process.argv.includes("--verdicts")) {
  let different = 0, number = 0;
  for (const run of runs) {
    const results = [];
    for (const check of [today, seen]) {
      const root = join(work, "case-" + number++);
      mkdirSync(root);
      today(root, "Directory");
      for (const project of [0, 1, 2]) {
        const dir = join(root, "projects", "prj_" + project, "segments");
        mkdirSync(dir, { recursive: true });
        for (let file = 0; file < 12; file++) writeFileSync(join(dir, `file-${String(file).padStart(2, "0")}.bin`), "fixture");
      }
      let outcome = "";
      try {
        run.make(root);
        globalThis.passes = [];
        globalThis.between = run.between && (() => run.between(root));
        try { check(root, "Directory", run.refuse); outcome = "accepted"; } catch (error) { outcome = "refused " + (error.exitCode ?? error.message); }
        const names = globalThis.passes.map(([status, out]) => status + ":" + out.trim().split(/\s+/).filter(Boolean).map(name => Buffer.from(name, "base64").toString("utf16le").split("case-")[1]?.replace(/^\d+/, "")).join(","));
        // Every item's owner and access list afterwards, without following links.
        const after = ps(walk(`"$($e.FullName.Substring($env:T.Length)) $($e.GetAccessControl('Access,Owner').GetSecurityDescriptorSddlForm('Access,Owner'))";if($e.Attributes -band [System.IO.FileAttributes]::ReparsePoint){continue}`) + ";[System.IO.Directory]::GetAccessControl($env:T).GetSecurityDescriptorSddlForm('Access,Owner')", root);
        results.push({ outcome, passes: names.map(name => name.split(":")[0]).join(">"), all: outcome + "\n" + names.join("\n") + "\n" + after });
      } catch (error) { results.push({ outcome: "CASE NOT MADE " + (error.stderr ?? error.message).toString().split("\n")[0], all: String(Math.random()) }); }
    }
    globalThis.between = undefined;
    const same = results[0].all === results[1].all;
    if (!same) different++;
    console.log(`${same ? "same     " : "DIFFERENT"} ${run.name.padEnd(56)} today: ${results[0].outcome} (passes ${results[0].passes || "-"})  new: ${results[1].outcome}`);
  }
  console.log(`${runs.length} cases, ${different} different`);
  if (different) process.exitCode = 1;
}
try { rmSync(work, { recursive: true, force: true }); } catch {}
