# Installs over a Scarlet engine that another program keeps starting, as an AI app using Scarlet's tools does.
# On 2026-12-22 updates left the old engine behind that way, and the new app refused to start with it.
$ErrorActionPreference = 'Stop'
$hooks = (Resolve-Path "$PSScriptRoot\..\..\apps\desktop\src-tauri\windows\hooks.nsh").Path
# The runner's own temp folder: the user's one has a short name (RUNNER~1), which a process's path doesn't show.
$root = Join-Path ($env:RUNNER_TEMP ?? [IO.Path]::GetTempPath()) "scarlet-hooks-$([Guid]::NewGuid().ToString('N').Substring(0,8))"
New-Item -ItemType Directory $root | Out-Null

# The runner has no NSIS. This is the copy Tauri builds the installer with (tauri-bundler 2.12).
$nsis = 'nsis-3.13'
Invoke-WebRequest "https://github.com/tauri-apps/binary-releases/releases/download/$nsis/$nsis.zip" -OutFile "$root\nsis.zip" -MaximumRetryCount 3 -RetryIntervalSec 5
if ((Get-FileHash "$root\nsis.zip").Hash -ne 'ba63dffc4410ee89193e1cb5a41989991bd77c61068da17e3156d136b7b0b3d8') { throw 'The NSIS download is not the expected file.' }
Expand-Archive "$root\nsis.zip" $root
$makensis = "$root\$nsis\makensis.exe"

# Two engines that only differ in what they are: each runs until it is stopped.
foreach ($version in 'old','new') {
    "public class Engine { public const string Version = `"$version`"; public static void Main() { System.Console.Write(Version); System.Threading.Thread.Sleep(600000); } }" | Set-Content "$root\$version.cs"
    powershell.exe -NoProfile -Command "Add-Type -OutputType ConsoleApplication -OutputAssembly '$root\$version.exe' -Path '$root\$version.cs'"
    if (!(Test-Path "$root\$version.exe")) { throw "Couldn't build the $version engine." }
}
$new = (Get-FileHash "$root\new.exe").Hash

function Test-Install($name, $prepare) {
    $dir = Join-Path $root $name
    New-Item -ItemType Directory $dir | Out-Null
    Copy-Item "$root\old.exe" "$dir\scarlet-engine.exe"
    @"
Unicode true
!include LogicLib.nsh
!define MAINBINARYNAME scarlet-desktop
!include "$hooks"
Name "Hooks"
OutFile "$root\$name-setup.exe"
RequestExecutionLevel user
SilentInstall silent
Section
  SetOutPath `$INSTDIR
  !insertmacro $prepare
  ; The app and its resources are copied here. The engine comes last.
  Sleep 4000
  File /a "/oname=scarlet-engine.exe" "$root\new.exe"
SectionEnd
"@ | Set-Content -Encoding utf8 "$root\$name.nsi"
    & $makensis /V2 "$root\$name.nsi" | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "makensis failed for $name." }
    $app = Start-Job -ArgumentList "$dir\scarlet-engine.exe" {
        param($engine)
        while ($true) {
            if (!(Get-Process | Where-Object { $_.Path -eq $engine })) { try { Start-Process $engine -WindowStyle Hidden } catch {} }
            Start-Sleep -Milliseconds 100
        }
    }
    try {
        $deadline = (Get-Date).AddSeconds(30)
        while (!(Get-Process | Where-Object { $_.Path -eq "$dir\scarlet-engine.exe" })) {
            if ((Get-Date) -gt $deadline) { throw 'The old engine never started.' }
            Start-Sleep -Milliseconds 100
        }
        Start-Process "$root\$name-setup.exe" -ArgumentList '/S', "/D=$dir" -Wait
        return (Get-FileHash "$dir\scarlet-engine.exe").Hash -eq $new
    } finally {
        Stop-Job $app; Remove-Job $app -Force
        Get-Process | Where-Object { $_.Path -like "$dir\*" } | Stop-Process -Force -ErrorAction SilentlyContinue
    }
}

try {
    # Stopping the engine alone isn't enough. If this ever passes, the test no longer shows the problem.
    if (Test-Install 'stopped-only' '_ScarletStopInstallDirProcesses preinstall') { throw 'The old engine was replaced without being cleared: this test no longer reproduces the problem.' }
    if (!(Test-Install 'cleared' 'NSIS_HOOK_PREINSTALL')) { throw 'The installer left the old engine in place.' }
    Write-Host 'The installer replaced an engine that kept being started.'
} finally {
    Start-Sleep -Milliseconds 500
    Remove-Item $root -Recurse -Force -ErrorAction SilentlyContinue
}
