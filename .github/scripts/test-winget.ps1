# One scenario per disposable Windows runner. Never install into a developer's profile.
param(
    [Parameter(Mandatory)][string] $Manifest,
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string] $Version,
    [Parameter(Mandatory)][ValidateSet('validate','install','user-upgrade','machine-upgrade')][string] $Scenario
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:RUNNER_OS -ne 'Windows' -or [Environment]::OSVersion.Version.Build -lt 26100) {
    throw 'Run this check on a disposable GitHub-hosted Windows Server 2025 runner.'
}
if (!(Test-Path -LiteralPath $Manifest -PathType Container)) { throw 'Expected a multi-file manifest directory.' }
$Manifest = (Resolve-Path -LiteralPath $Manifest).Path

# Older Server images can have an App Installer that predates the manifest schema.
function Test-WinGetVersion {
    if (!(Get-Command winget.exe -ErrorAction SilentlyContinue)) { return $false }
    try { $client = winget.exe --version } catch { return $false }
    return $LASTEXITCODE -eq 0 -and $client -match '^v(\d+\.\d+\.\d+)' -and [version]$Matches[1] -ge [version]'1.28.0'
}
if (!(Test-WinGetVersion)) {
    Install-Module Microsoft.WinGet.Client -Repository PSGallery -Scope CurrentUser -Force
    Repair-WinGetPackageManager -Latest -AllUsers -Force
    if (!(Test-WinGetVersion)) { throw 'WinGet 1.28 or newer is required.' }
}
winget.exe validate --manifest $Manifest --disable-interactivity
if ($LASTEXITCODE -ne 0) { throw "WinGet validation failed ($LASTEXITCODE)." }
if ($Scenario -eq 'validate') { return }

$machine = $Scenario -eq 'machine-upgrade'
$scope = if ($machine) { 'machine' } else { 'user' }
$uninstall = 'Microsoft\Windows\CurrentVersion\Uninstall'
function Get-ScarletEntries {
    foreach ($root in 'HKCU:\Software', 'HKLM:\Software', 'HKLM:\Software\WOW6432Node') {
        if (!(Test-Path -LiteralPath "$root\$uninstall")) { continue }
        Get-ItemProperty -Path "$root\$uninstall\*" | Where-Object { $_.DisplayName -in 'Scarlet','Scarlet Early Access' }
    }
}
function Assert-ScarletInstall([string] $Expected) {
    $entries = @(Get-ScarletEntries)
    if ($entries.Count -ne 1 -or $entries[0].DisplayName -ne 'Scarlet') {
        throw 'Expected exactly one stable installation and no Early Access entry.'
    }
    $entry = $entries[0]
    $dir = if ($machine) { "$env:ProgramFiles\Scarlet" } else { "$env:LOCALAPPDATA\Scarlet" }
    $target = if ($machine) { 'HKEY_LOCAL_MACHINE' } else { 'HKEY_CURRENT_USER' }
    if ($entry.PSParentPath -notlike "*::${target}\Software\$uninstall" -or
        $entry.Publisher -ne 'Forward Future' -or $entry.DisplayVersion -ne $Expected -or
        $entry.InstallLocation.Trim('"','\') -ne $dir -or
        ($machine -and $entry.WindowsInstaller -ne 1) -or (!$machine -and $entry.PSChildName -ne 'Scarlet')) {
        throw "Incorrect $scope installation for $Expected at $($entry.PSPath)."
    }
    $app = Get-Item -LiteralPath "$dir\scarlet-desktop.exe"
    if ($app.VersionInfo.ProductVersion -notin $Expected,"$Expected.0") { throw 'The installed Scarlet executable has the wrong version.' }
    Write-Host "Verified Scarlet $Expected ($scope) in $dir."
}

if (@(Get-ScarletEntries).Count) { throw 'This runner already has Scarlet installed.' }
if ($Scenario -ne 'install') {
    $previous = '0.1.1241'
    if ([version]$Version -le [version]$previous) { throw "Expected a release newer than $previous." }
    if ($machine) {
        $suffix = '.msi'
        $hash = 'ae9c555e6c0ac5c71cee6266f5f0a6536612b931f1931cde004f51f0aafe61a7'
    } else {
        $suffix = '-Setup.exe'
        $hash = 'f25c49e2ef6c106f522f4cc4f31960765e71f5f10935da3dfc19e0df77de081e'
    }
    $name = "Scarlet-$previous-Windows-x64$suffix"
    $file = Join-Path $env:RUNNER_TEMP $name
    Invoke-WebRequest -Uri "https://github.com/Forward-Future/scarlet/releases/download/v$previous/$name" -OutFile $file
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $hash) { throw 'Previous installer hash mismatch.' }
    $process = if ($machine) {
        Start-Process msiexec.exe -ArgumentList "/i `"$file`" /qn /norestart" -WindowStyle Hidden -Wait -PassThru
    } else {
        Start-Process $file -ArgumentList '/S' -WindowStyle Hidden -Wait -PassThru
    }
    if ($process.ExitCode -ne 0) { throw "Previous installer exited with $($process.ExitCode)." }
    Assert-ScarletInstall $previous
}

winget.exe settings --enable LocalManifestFiles --disable-interactivity
if ($LASTEXITCODE -ne 0) { throw "Could not enable local manifests ($LASTEXITCODE)." }
$options = @('--manifest', $Manifest, '--silent', '--disable-interactivity', '--accept-package-agreements', '--accept-source-agreements')
if ($Scenario -eq 'install') {
    winget.exe install @options --scope user
} else {
    winget.exe upgrade @options
    # A local manifest has no catalog history linking the old and new MSI product codes.
    if ($machine -and $LASTEXITCODE -eq 0x8A150014) {
        Write-Host '::warning::WinGet could not correlate the old MSI locally. Testing the in-place MSI upgrade only.'
        winget.exe install @options --scope machine
    }
}
if ($LASTEXITCODE -ne 0) { throw "WinGet $Scenario failed ($LASTEXITCODE)." }
Assert-ScarletInstall $Version
